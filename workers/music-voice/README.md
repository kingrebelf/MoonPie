# Worker `music-voice`: Seed-VC voice swap

Swaps the singer of a finished song into another voice. The vocals are separated from the band (htdemucs_ft, or the
song's own stems), converted to the target voice with [Seed-VC](https://github.com/Plachtaa/seed-vc)'s singing model
(44.1 kHz, f0-conditioned, zero-shot from a 1-25 s sample of the target voice), and mixed back over the original
instrumental. Typical use: an ACE or LeVo song re-sung in a voice from Moon-Pie's voice library
(`~/moonpie-data/outputs/avatar/voices/<id>.wav`).

Op `separate` uses the same separator on its own: it splits any song or uploaded recording into `vocals.wav` and
`instrumental.wav` (see [Op `separate`](#op-separate-vocals--backing-track)).

## Licences

| Part | Licence | Commercial use | Source |
|---|---|---|---|
| Seed-VC code | **GPL-3.0** | yes (copyleft) | github.com/Plachtaa/seed-vc `LICENSE` |
| Seed-VC singing weights (`DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth`) | **GPL-3.0** | yes | HF `Plachta/Seed-VC` model card |
| Whisper-small (content encoder) | Apache-2.0 | yes | HF `openai/whisper-small` |
| BigVGAN v2 44 kHz 128-band (vocoder) | MIT | yes | HF `nvidia/bigvgan_v2_44khz_128band_512x` |
| RMVPE (f0) | MIT | yes | HF `lj1995/VoiceConversionWebUI` |
| CAM++ (speaker style) | Apache-2.0 | yes | HF `funasr/campplus` |
| demucs htdemucs_ft (separation) | MIT | yes | github.com/facebookresearch/demucs |

No part is non-commercial, so the manifest says `commercial_use: true`. What that does **not** cover:

- **GPL-3.0.** Moon-Pie does not vendor or link Seed-VC: the source checkout lives in the runtime directory
  (`${MOONPIE_MUSIC_ENVS}/../src/seed-vc`, i.e. `${MOONPIE_RUNTIME}/src/seed-vc` with default roots) and runs in this
  separate worker process, which talks to the server over loopback HTTP. This worker file itself imports Seed-VC's
  modules; if Moon-Pie ever *distributes* this worker together with Seed-VC (an installer bundle, a container image),
  that combined work must be offered under GPL-3.0 terms (source of the worker included). Running it as a service
  does not trigger GPL obligations (GPL-3.0, unlike AGPL, has no network clause). The generated audio is output, not
  a derivative of the code, and is not GPL-covered. Seed-VC's weights are GPL-3.0 as well; the same reasoning applies
  (we run them, we do not redistribute them).
- **Rights in the inputs.** The song may carry its own terms (an ACE song: free; a LeVo song: Tencent's
  non-commercial licence stays with it, so a voice-swapped LeVo song is still non-commercial). Using a real person's
  voice needs that person's consent (the voice library records `consent`); the result metadata repeats
  `license_note` for the UI.

The weights' training data are not documented on the model cards; Seed-VC's README makes no statement about it.

## Provenance and security review (2026-11-27)

| What | Where | Version |
|---|---|---|
| Seed-VC source | `${MOONPIE_MUSIC_ENVS}/../src/seed-vc` (`SEEDVC_SRC`) | github.com/Plachtaa/seed-vc @ `51383efd` (2025-04-20) |
| Weights | `${MOONPIE_MUSIC_MODELS}/seed-vc/{seed-vc,whisper-small,bigvgan_v2_44khz_128band_512x,rmvpe,campplus,demucs}` (`MUSIC_VOICE_MODELS`) | pinned revisions + sha256 in `manifest.json` `downloads` |

Read before running: the worker imports only Seed-VC's `modules/` (47 files); not `inference.py`, `app*.py`,
`hf_utils.py` (those download from the Hub into `./checkpoints` and set `HF_HUB_CACHE`).

- No network on the worker's path: no `requests`/`urllib`/`socket` anywhere in `modules/`; `hf_hub_download` only in
  `BigVGAN._from_pretrained` (not used: the worker builds BigVGAN from the local `config.json`); the only
  `subprocess` is BigVGAN's CUDA-kernel builder (not used, `use_cuda_kernel=False`). Whisper is loaded with
  `local_files_only=True`; `HF_HUB_OFFLINE=1` / `TRANSFORMERS_OFFLINE=1` are set anyway.
- No `eval`/`exec`, no obfuscated or base64 payloads (the one `base64` is a file-name hash in the unused OpenVoice
  helper).
- Pickles: every checkpoint is loaded with `torch.load(weights_only=True)`. Seed-VC's own `torch.load` calls
  (`load_checkpoint`, `RMVPE`) run inside `weights_only_loads()`, which forces it. The demucs package file pickles its
  model class and kwargs; it is loaded `weights_only` with exactly `demucs.htdemucs.HTDemucs`, `fractions.Fraction` and
  numpy dtype/scalar allowed, and the worker builds `HTDemucs(**kwargs)` itself (demucs' own loader uses full pickle).
  Whisper is safetensors. No unavoidable full-pickle load remains.
- `descript-audio-codec` is not installed: `modules/length_regulator.py` imports `dac.nn.quantize.VectorQuantize` but
  never builds it for this model; the worker inserts a stub module that raises if it were ever built.
- Writes: only the three outputs (temp name + rename). Seed-VC's `inference.py` (not used) writes `./checkpoints`
  and output files.

## Start

```
MOONPIE_WORKER_TOKEN=... CUDA_VISIBLE_DEVICES=<gpu> CUDA_DEVICE_ORDER=PCI_BUS_ID \
MUSIC_VOICE_MODELS=$MOONPIE_MUSIC_MODELS/seed-vc SEEDVC_SRC=$MOONPIE_RUNTIME/src/seed-vc \
HF_HUB_OFFLINE=1 TORCHDYNAMO_DISABLE=1 TQDM_DISABLE=1 MPLBACKEND=Agg \
MOONPIE_WORKER_READ_ROOTS=$MOONPIE_HOME/outputs \
    $MOONPIE_MUSIC_ENVS/music-voice/bin/python workers/music-voice/worker.py --port <port> [--load]
```

Weights: `MUSIC_VOICE_MODELS`, else `$MOONPIE_MUSIC_MODELS/seed-vc`. Source: `SEEDVC_SRC`, else
`$MOONPIE_MUSIC_ENVS/../src/seed-vc`. No load options. Inputs are read only from the job's `input_dir` /
`output_dir` and `MOONPIE_HOME` / `MOONPIE_WORKER_READ_ROOTS` (the common `JobContext.resolve_input`, as music-ace's
`reference_audio`); anything else is `422 invalid_spec` ("path is outside the directories this worker may read").

`/health.details`: `engine`, `label`, `license`, `commercial_use`, `sample_rate`, `max_seconds`, `models_dir`,
`source_dir`; when loaded also `separator`, `vocoder`, `content_encoder`, `f0`, `parked`.

## Op `convert`

The server sends either a finished song of the caller (with its stems when it has them) or a song the caller
uploaded ("Sing my upload in a library voice", `POST /v1/music/voice` with `song`). An upload is checked by the
server first (WAV/FLAC/MP3/OGG, 3-600 s from its headers, at most 90 MiB), stored as `inputs/song.<ext>` in the job
directory and sent as an absolute `song_path` with no stems, so the worker separates the vocals itself.

| Field | Default | Limits / meaning |
|---|---|---|
| `song_path` | required | The finished song: WAV/FLAC/OGG/MP3, 1-600 s, at most 256 MB. Absolute inside a read root, or relative to `input_dir` |
| `voice_path` | required | Target voice sample (speech or singing). Leading/trailing silence is trimmed; 1 s minimum, the first 25 s are used (upstream cap); 5-20 s of clean speech works well |
| `vocals_path` | `null` | The song's vocal stem (e.g. LeVo `vocals.wav`). Together with `instrumental_path` separation is skipped |
| `instrumental_path` | `null` | The song's instrumental stem; both or neither (`422` otherwise); lengths must agree within 0.5 s |
| `pitch` | `"auto"` | `"auto"` or integer semitones -12..12, applied to the vocal line's f0 (see below) |
| `similarity` | `0.7` | 0..1 = Seed-VC `inference_cfg_rate` (classifier-free guidance towards the reference voice). 0.7 is upstream's default; 0 turns guidance off (half the DiT cost, keeps more of the original singer's character) |
| `quality` | `"high"` | `fast`: 10 diffusion steps, 1 demucs shift. `high`: 30 steps (upstream recommends 30-50 for singing), 2 demucs shifts |
| `seed` | `null` | null: drawn and reported |
| `normalize` | `true` | Peak-normalise the mix to -1 dBFS (as music-ace). false: the mix keeps its level unless it would clip, then it is pulled down to -1 dBFS |

**Pitch.** Seed-VC's own `auto_f0_adjust` shifts the sung line continuously to the reference voice's median pitch.
Over an unchanged instrumental that detunes the vocal (a 3.4-semitone shift is out of key with the band), so `"auto"`
here only shifts by whole octaves: it compares the song's vocal median f0 (RMVPE) with the voice sample's median
raised by 7 semitones (speech sits below the same person's singing range), and moves an octave (-12 or +12) only
when the two are at least 9 semitones apart; otherwise 0. Measured: ACE female vocal (311 Hz) to a male speaking
voice (116 Hz) -> estimate -10.1 -> -12; tenor lines of 248-262 Hz to the same voice -> about -6/-7 -> 0 (an
earlier rule, +4 st and round-to-nearest, dropped them into bass). An integer is used as given; a
non-octave value gets `metadata.pitch_note` (out of key with the band).

**Outputs** (stereo 24-bit PCM WAV at the song's own sample rate, e.g. 48 kHz for ACE / LeVo):
`audio.wav` (the new mix), `vocals.wav` (converted vocal, mono in both channels), `instrumental.wav`. All three share
one gain, so `vocals.wav + instrumental.wav = audio.wav`. Without stems the instrumental is the original song minus
the separated vocal (at the song's rate, no resampling of the band), so nothing of the band is lost to the separator.

Stages and progress: `separating` 0.02-0.3 (per demucs segment; with stems it is a no-op), `converting` 0.3-0.9
(content features, pitch tracking, then "diffusion step i of n" over all windows), `mixing` 0.92.

**Long songs.** Seed-VC's DiT context is 30 s including the reference prompt, so the song is converted in windows of
30 s minus the reference length (a 19.5 s sample: 903 frames = 10.5 s; a 600 s song: 59 windows), 16 frames
(186 ms) shared and crossfaded (cos^2 / sin^2), as upstream `inference.py`. Whisper features run in 30 s windows with
5 s overlap (as upstream), RMVPE in 30 s windows with 1 s context (upstream runs it on the whole file, which needs
GBs at 600 s).

**Mixing.** The converted vocal is gated by the original vocal stem's activity (frames above max(-50 dBFS, loudest
frames - 40 dB), 150 ms hold, 30 ms ramps) so the hiss the model renders over silent stretches is removed, then
RMS-matched to the original vocal stem over the sung frames (clamped to +-12 dB), resampled to the song's rate and
added to the instrumental.

`result_metadata`: `engine`, `model`, `quality`, `steps`, `similarity`, `cfg_rate`, `seed`, `pitch`, `pitch_mode`,
`pitch_shift` (semitones applied), `pitch_estimate`, `source_median_hz`, `voice_median_hz`, `pitch_note`,
`separated`, `separator`, `demucs_shifts`, `seconds`, `duration`, `sample_rate`, `channels`, `voice_seconds`, `chunks`,
`window_frames`, `vocal_gain_db`, `master_gain_db`, `sung_fraction`, `normalize`, `peak`, `rms_dbfs`,
`vocals_rms_dbfs`, `instrumental_rms_dbfs`, `license`, `licenses`, `commercial_use`, `license_note`, `peak_vram_mb`,
`timings`.

### Vocal level and the master

The converted vocal is gated to where the original sang, then follows the original vocal's level section by section
(`section_gains`: RMS over sung frames in 3 s windows every 1 s, each within ±12 dB and within 10 dB of the whole
song's gain, median-smoothed, interpolated); the master goes through a gentle look-ahead limiter (`limiter_gain`:
5 ms blocks, ceiling 0.5 dB under the output peak, 150 ms release) before the peak normalisation, and the stems get the
same gain curve so they still sum to the mix. Result fields `vocal_gain_db` (whole song), `vocal_gain_range_db`,
`limiter_db`. On the baritone demo song (docs/benchmarks/voice-cloning.md) the sections ranged from -10 to +4.4 dB and
the limiter took 3.5 dB off the loudest peaks.

### Voice profiles in `convert`

A voice profile sends `voice_path` = its sung reference (`reference_kind: "singing"`: compared note for note, not
raised 7 semitones like speech), `checkpoint_path` = its voice model (the DiT and length regulator are swapped in for
the job and kept loaded until another is asked for; the base weights wait on the CPU), `style_paths` = its sung clips
(the CAM++ style is their mean, with the voice model), and `singer_range` + `key_match` with pitch `auto`: the song's
vocal tessitura (15th to 85th percentile of its f0) is moved to the middle of the singer's range, by whole octaves when
that keeps the line inside it (`octave`), else by any number of semitones with the backing track transposed by the
same interval (Rubber Band through ffmpeg, `song`). Result fields `key_mode`, `backing_shift`, `vocal_tessitura`,
`singer_range`, `voice_model`, `style_clips`, `reference_kind`.

## Op `finetune`

Trains a voice model on one person's recordings: `samples` (`[{path, kind}]`), `steps` (null: about 20 passes over the
pieces, 100 to 1500), `batch_size` (2). The recordings are cut at quiet points into 1 to 25 s pieces at 44.1 kHz;
`finetune.py` runs Seed-VC's own trainer (`train.py` of the checkout) in a child process on this GPU with every hub
download mapped to the local models, plus two files only training needs, kept in
`${MOONPIE_MUSIC_MODELS}/seed-vc/finetune/` (OpenVoice V2's tone-colour converter `converter/checkpoint.pth` +
`config.json`, MIT, from `myshell-ai/OpenVoiceV2`; Seed-VC's `se_db.pt` from `Plachta/Seed-VC`). Progress is the
child's JSON lines; cancel stops it after the current step (the model so far is kept). Output `voice_model.pth` (fp16,
about 0.4 GB). Measured on a V100: about 1 step a second at batch 2, 9.4 GB of GPU memory on top of the worker's
2.4 GB (checked before it starts; refused with a clear error when the GPU lacks it). The pool reserves only the
worker's inference memory (`vram_mb`), so the check protects the other models on the card. On the VocalSet singer f1
(147 s), 150 steps sang closest to her; 600 steps over-fitted (`docs/benchmarks/voice-cloning.md`).

## Environment

`${MOONPIE_MUSIC_ENVS}/music-voice`: uv venv, Python 3.12.15, torch 2.9.1+cu128 / torchaudio 2.9.1 (cu128 keeps sm_70),
transformers 4.46.3 (Seed-VC's pin), numpy 1.26.4, librosa 0.10.2, demucs 4.0.1 (`--no-deps`, plus julius, openunmix,
lameenc, omegaconf, dora-search for its imports), matplotlib (imported by BigVGAN's module). Exact list:
`requirements.txt`. Seed-VC itself is not pip-installed; its requirements (torch 2.4, gradio, funasr, modelscope,
descript-audio-codec, ...) are not needed. numpy must stay 1.26.x: a later `uv pip install matplotlib` pulled numpy 2.5,
which renamed `numpy.core` and broke the demucs weights_only allow-list.

V100 (sm70): no bf16, no flash-attn. The DiT runs under fp16 autocast and Whisper in fp16 (as upstream); BigVGAN,
RMVPE, CAM++ and demucs in fp32. `TORCHDYNAMO_DISABLE=1`, `TQDM_DISABLE=1` (Seed-VC's Euler solver has a tqdm bar).

## Measurements (Tesla V100-PCIE-32GB, GPU 2, 2026-11-27, standalone worker over HTTP)

| | |
|---|---|
| `/load` (all six models, HDD, warm page cache) | 14.5-15.3 s |
| VRAM loaded, idle | 2.0 GB allocated / 2.05 GB reserved; 2.4 GB on the card |
| Job peak VRAM (allocated) | 2.77 GB (48-60 s), 2.86 GB (224 s), 3.58 GB (600 s high; 4.7 GB reserved, 5.1 GB on the card) |
| Host RSS | 1.7 GB loaded, peak 4.1 GB (224 s song), 6.3 GB (600 s song); parked 3.9 GB |
| Park / unpark | 2.0 s / 0.6 s; parked: 78 MB allocated, 0.5 GB on the card |
| 48 s LeVo song with stems, fast / high | 10.5 s / 18.9 s (no separation) |
| 60 s ACE song, fast / high | 13.4 s (separate 2.1, convert 10.2) / 26.1 s (separate 3.5, convert 21.4) |
| 224 s ACE song, fast / high | 53.5 s (separate 7.4, convert 41.2, mix 4.2) / 122 s (separate 12.7, convert 104.5) |
| 600 s song, high | 364 s (separate 34, convert 315, mix 12; 59 windows) |

Seconds of compute per minute of song: **fast ~13-14 s/min, high ~26-36 s/min** (with a ~20 s voice sample; a
shorter sample gives longer windows and fewer of them). The first job after start paid ~10 s of numba warm-up for
`librosa.effects.trim`; the worker now trims with its own RMS gate.

Listen-proxy checks (all test outputs): exact song duration, mix peak -1.0 dBFS with 0 samples at or above 0.999 (no
clipping), mix RMS -16 to -19 dBFS, vocal stem active 46-77 % of 50 ms frames above -45 dBFS (never silent), stems sum
to the mix. On the LeVo song with its own stems: converted-vs-original vocal envelope correlation 0.85-0.86 (timing
kept); RMVPE pitch of the converted vocal vs the original line shifted -12: median error 14-15 cents, 88-90 % of
voiced frames within 50 cents, 1-4 % octave errors; CAM++ speaker similarity converted-vs-voice-sample 0.73-0.74
(original singer vs sample 0.10; similarity 0 with another voice: 0.66). CAM++ is also Seed-VC's style encoder, so
that number flatters the model somewhat.

### Known quality issues

- The converted vocal inherits the voice sample's recording quality. The library samples are 24 kHz (nothing above
  12 kHz); "Colin" (`v6099a2e7`) has 96 % of its energy below 1 kHz, and his conversions are correspondingly dark
  (vocal spectral centroid ~600 Hz vs ~1.3-1.6 kHz with "Ben"; the original LeVo singer 1.8 kHz). Better samples (44.1/48 kHz,
  close mic, no room) give brighter vocals.
- The voice samples are speech; singing a melody far outside the speaker's range (here female songs -> male voices,
  one octave down) works, but the timbre at the extremes is less like the speaker.
- Separation leaves some reverb / backing vocals in the vocal stem; those are converted too. Songs with stems (LeVo)
  avoid this.

## Op `separate` (vocals / backing track)

Splits any song or recording into its singing voice and its backing track with the same htdemucs_ft vocal model the
voice swap uses, and nothing else (no voice conversion). The server's `POST /v1/music/stems` and `stems: true` on an
ACE song use it.

| Field | Default | Limits / meaning |
|---|---|---|
| `song_path` | required | The song or recording: WAV/FLAC/OGG/MP3 (M4A through audioread), 1-600 s, at most 256 MB. Absolute inside a read root, or relative to `input_dir` |
| `quality` | `"high"` | `fast`: 1 demucs shift. `high`: 2 shifts averaged (cleaner, twice the separation time) |
| `seed` | `null` | Seed of demucs' random shifts; null: drawn and reported |
| `normalize` | `false` | Peak-normalise to -1 dBFS. false: the song keeps its level; only a clipping song is pulled down to -1 dBFS |

**Outputs** (stereo 24-bit PCM WAV at the song's own sample rate; a mono upload comes out stereo): `audio.wav` (the
song itself, with the same gain as the stems), `vocals.wav` (the separator's vocal estimate, resampled back from
44.1 kHz), `instrumental.wav` (the song minus that vocal, at the song's rate). So `vocals.wav + instrumental.wav =
audio.wav` exactly, and none of the band is lost to the separator's resampling.

Stages: `separating` 0.02-0.3 (one progress event every 5 demucs segments), `mixing` 0.9. Cancellation is checked
before every demucs segment. Errors map like `convert` (`out_of_memory`, `worker_fatal` on a CUDA assert, `failed`).

`result_metadata`: `engine` (`htdemucs_ft`), `separator`, `quality`, `demucs_shifts`, `seed`, `seconds`, `duration`,
`sample_rate`, `channels`, `channels_in`, `normalize`, `master_gain_db`, `peak`, `rms_dbfs`, `vocals_rms_dbfs`,
`instrumental_rms_dbfs`, `vocal_level_db` (vocal stem RMS minus the song's), `vocals_found` (false when the vocal
stem is more than 30 dB below the song: probably an instrumental), `license` (`MIT`), `licenses`, `commercial_use`,
`license_note` (the stems keep the rights of the source audio), `peak_vram_mb`, `timings`.

The op runs on the loaded worker, so the first split after idle loads the whole voice-swap stack (about 2 GB of VRAM;
see Measurements). Expected cost from the `separate` timings measured for `convert`: about 2 s (fast) / 3.5 s (high)
for a 60 s song, 34 s for 600 s high. Not yet measured as its own op on the GPU.

## Park / unload

`park`: every module `.to("cpu")` (about 1.9 GB of weights; small enough that plain host copies are fine), the
allocator cache is emptied; `/load` brings them back in 0.6 s. `unload`: references dropped, `gc`, `empty_cache`.

## Tests

- `workers/music-voice/tests/test_music_voice_units.py` (52 tests, no GPU): manifest contract (vram_mb covers the
  peak), schema defaults and limits, similarity/quality mapping, octave-only auto pitch, window planning and crossfade
  (seamless on identical overlaps), Whisper/RMVPE window spans, gate, loudness match, mix with shared gain and clip
  guard, reference trimming, path refusal (absolute outside roots, `..`, missing), stems pairing and length check,
  whole jobs with a fake engine (outputs, 24-bit, stems sum, stages, progress, cancellation, OOM mapping, NaN, park /
  unload), the dac stub and the forced `weights_only`.
- `workers/music-voice/tests/test_music_voice_separate.py` (18 tests, no GPU): the `separate` op's manifest entry
  and schema, stems that sum to the song (with and without normalising, clip guard), whole jobs with the fake engine
  (outputs, stages, shifts per quality, metadata keys = manifest, mono upload, "no vocals found", path refusal, short
  and unreadable audio, cancellation, OOM, NaN, parked worker).
  `$MOONPIE_MUSIC_ENVS/music-voice/bin/python -m pytest workers/music-voice/tests`
- `--self-check`: ok.
- End to end over HTTP (`workers/dev/run_job.py --url`): LeVo song with stems (fast, high, similarity 0), ACE 60 s
  (fast, high), ACE 224 s (fast, high), a 600 s song (high), `422` for `/etc/passwd`, cancel during a job
  (`cancelled` after 0.3 s), park / unpark / a job after unpark, `/unload exit`.
