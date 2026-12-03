# music-levo: LeVo 2 (Tencent SongGeneration v2 large)

Text + lyrics to a full song with sung vocals (up to 4 min 30 s, multilingual), 48 kHz stereo, optional vocals /
instrumental stems and a 10 s style reference. Model: `lglg666/SongGeneration-v2-large` (about 4B parameters,
hybrid LM + diffusion: the LeLM language model "composes" mixed + vocal + accompaniment tokens at 25 per second,
a diffusion decoder + VAE "renders" them to audio).

## Licence: NON-COMMERCIAL ONLY

Code and weights are under Tencent's **"License Terms of SongGeneration"**: use *"only for academic, research and
education purposes, and refrain from using it for any commercial or production purposes under any circumstances"*.

- In Moon-Pie this worker is for the owner's **personal, non-commercial** use. The manifest says
  `commercial_use: false` and `license_note`; every result's metadata repeats `license`, `license_note` and
  `commercial_use: false`; every WAV carries a LIST/INFO comment "LeVo 2 — non-commercial use only ..." and a
  copyright note. The UI must show the note next to the engine. For commercial work use `music-ace` (ACE-Step 1.5).
- **Takedown note.** Tencent has removed the official repository (github.com/tencent-ailab/SongGeneration now 404)
  and the `tencent/SongGeneration` Hugging Face model. The weights used here remain on the first author's account
  (`lglg666/SongGeneration-v2-large`, `lglg666/SongGeneration-Runtime`) and the code comes from a fork. Nobody has
  published a reason. Treat the model as possibly withdrawn: do not redistribute weights or code, do not offer it to
  third parties or behind a public API, and disable / delete it if Tencent or the authors ask. Removing it is: drop
  `pool.models.music-levo`, delete `${MOONPIE_MUSIC_MODELS}/levo2`, `${MOONPIE_MUSIC_ENVS}/music-levo` and
  `${MOONPIE_RUNTIME}/src/SongGeneration`.

## Provenance

| What | Where | Version |
|---|---|---|
| Research code | `${MOONPIE_RUNTIME}/src/SongGeneration` (`LEVO_SRC`), clone of github.com/AMAImedia/SongGeneration2-LeVo2, a fork of the withdrawn tencent-ailab repo | HEAD `b1b03ec` (authored by tencent-ailab, 2026-03-10); all 56 commits are by the Tencent authors (lg-lg, stephenlei, waytan, tencent-ailab); the fork added none |
| Runtime (tokenizers, VAE, Qwen2 tokenizer files, stable_audio_tools + demucs source, htdemucs weights) | `${MOONPIE_MUSIC_MODELS}/levo2` (`LEVO_HOME`) | `lglg666/SongGeneration-Runtime` @ `cc258cc6` |
| LM checkpoint | `${MOONPIE_MUSIC_MODELS}/levo2/ckpt/songgeneration_v2_large` (`LEVO_CKPT`) | `lglg666/SongGeneration-v2-large` @ `11580536` (model.pt sha256 `dc763aa9…`) |

Not needed: `tools/new_auto_prompt.pt` (only a git-LFS pointer in the fork; used by the upstream "auto prompt by
genre" mode, which this worker does not offer), `ckpt/encode-s12k.pt` and the content-vec cache (not read by the v2
inference path), flash-attention.

### Security review of the third-party code (2026-11-27)

Reviewed before it was run: `LEVO_SRC` (181 Python files) and the Python in the Runtime repo
(`third_party/demucs`, `third_party/stable_audio_tools`).

- No network access on the inference path: no `requests`/`urllib`/`socket`/`http` imports anywhere; the only
  `torch.hub.load` is in an unused vocoder helper (`Flow1dVAE/tools/get_melvaehifigan48k.py`, MelGAN branch that is
  never selected); `from_pretrained` calls read local paths (Qwen2 tokenizer, a bundled w2v2 config).
  `HF_HUB_OFFLINE=1` / `TRANSFORMERS_OFFLINE=1` are set anyway.
- No telemetry, no base64 / compressed blobs, no obfuscated code; the only very long line is a dict of
  spectrogram statistics.
- `subprocess`: only `ffprobe`/`ffmpeg` in `Flow1dVAE/audio.py` and `nvidia-smi` in training extract scripts; none
  is imported by the worker's path.
- `eval`: the upstream entry points register an OmegaConf resolver `eval` = Python `eval` for the config's
  `${eval:...}` (one arithmetic expression). The worker registers an arithmetic-only resolver instead. Other `eval`s
  are in training code (fairseq/MERT config strings), not imported.
- Pickles: `torch.load` of `model.pt` is done by the worker with `weights_only=True, mmap=True`; the upstream loaders
  (VAE `.ckpt`, htdemucs `.pth`) call `torch.load` without arguments, which is `weights_only=True` by default since
  torch 2.6; the decoders are safetensors.
- Writes: htdemucs' `separate()` writes stem files (and needs ffmpeg / torchaudio I/O); the worker calls its
  `apply_model` in memory instead. The worker writes only its outputs and a private temp dir that is removed.
- Runtime repo Python (`third_party/demucs`, `third_party/stable_audio_tools`, 58 files): `subprocess` only for
  ffmpeg/ffprobe in demucs audio I/O and an `ls` in stable_audio_tools' dataset code; `hf_hub_download` /
  `dac.utils.download` only in stable_audio_tools' `pretrained.py` / DAC pretransform, neither used (the VAE is
  built from the local config, type oobleck). Nothing on the worker's path reaches the network.
- Hashes: model.pt and the four large Runtime files match the sha256 of the Hub's LFS records.

## Environment

`${MOONPIE_MUSIC_ENVS}/music-levo`: uv venv, Python 3.11.18, torch 2.9.1+cu128 (sm70 kernels for the V100s),
upstream `requirements.txt` without its torch pins + `requirements_nodeps.txt --no-deps`, then hydra-core 1.3.2 / antlr4 4.9.3 / omegaconf 2.3.0 (hydra 1.0.7 does not import on Python 3.11) and setuptools<81 (pkg_resources for clip via k_diffusion). `requirements.txt` here
is the freeze. torchaudio 2.9 cannot load/save files without torchcodec, so the worker uses soundfile for all file
I/O. `TORCHDYNAMO_DISABLE=1`, `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True` (measured: keeps the cache at the real peak), no flash-attention (`cfg.lm.use_flash_attn_2=False`, eager attention).

Precision: LM weights fp16 under fp16 autocast (upstream); diffusion decoder fp32 weights under fp16 autocast
(upstream); VAE fp32. cuDNN is disabled as upstream does.

## Op `generate`

| Field | Mapping to LeVo |
|---|---|
| `prompt` | Style description as comma-separated tags (upstream rule: tags, not sentences), lower-cased; newlines/semicolons become commas. Prefixed with `[Musicality-very-high]` (v2). At most 100 tokens (refused above). |
| `lyrics` | Converted to LeVo's `gt_lyric`: `[Verse]`/`[Pre-Chorus]`/`[Rap]` -> `[verse]`, `[Chorus]`/`[Hook]`/`[Refrain]` -> `[chorus]`, `[Bridge]`/`[Breakdown]` -> `[bridge]`, `[Intro]`/`[Outro]`/`[Instrumental]`/`[Solo]`/`[Interlude]` -> `[intro-*]`/`[outro-*]`/`[inst-*]` (size `short` unless the tag says medium/long; short ~0–10 s, medium ~10–20 s), sections joined with ` ; `, one line = one sentence. Punctuation is made half-width; `!?;:…` end a sentence, commas and other symbols are dropped, apostrophes inside words kept. English (and other spaced scripts): every sentence ends with `.`; Chinese/Japanese: `.` between phrases, none at the end (README rules). Text before the first tag is sung as a verse; words in instrumental sections are dropped; unknown tags are refused. Lyrics already in LeVo form pass unchanged. At most 600 tokens (about 2000 characters of English; refused above). |
| `instrumental` | Upstream pure-music mode (`[Pure-Music]` + lyrics `.`, decode with the "no vocals" code). Ignores `lyrics`, `vocal`, `stems`. |
| `vocal` | `female` / `male` prepended to the description unless the prompt already names a gender. |
| `bpm` | Appended as `the bpm is N` (upstream example). |
| `key`, `time_signature`, `negative_prompt` | Not supported by LeVo: ignored, listed in `metadata.ignored`. |
| `seconds` | LM length cap (`duration`). `null`: the model ends the song itself (EOS), at most 270 s. If the cap is hit the song is cut with a 2 s fade and `metadata.truncated` is true; the model cannot aim at a length, so shorter songs need fewer sections. |
| `seed` | Seeds Python, NumPy and torch (CPU + CUDA); `null` draws one, reported. |
| `quality` | Diffusion steps: `high` 10 (the upstream value), `fast` 5. |
| `style_strength` | LM CFG coefficient, piecewise linear: 0 -> 1.0, 0.5 -> 1.5 (upstream), 1 -> 2.5. |
| `weirdness` | Temperature 0.6 / 0.9 / 1.2 and top_k 17 / 50 / 150 at 0 / 0.5 / 1 (0.9 / 50 are the upstream v2 values on a 32 GB card). Repetition window 50 and top_p 0 as upstream. |
| `reference_audio` | Upstream "prompt audio": first 10 s, resampled to 48 kHz stereo, vocals separated with htdemucs, encoded with the 1rvq + dual-track tokenizers and used both as LM prompt and as in-context latent for the decoder. As upstream advises, it replaces the text description (`prompt`, `bpm`, `vocal` then go to `ignored`). The extra encoders are loaded on first use and then kept in host RAM. |
| `stems` | Renders `vocals.wav` (accompaniment code silenced) and `instrumental.wav` (vocal code silenced) from the same LM tokens: two more diffusion passes. They are renders, not a separation, so `vocals + instrumental` is close to but not exactly `audio.wav`. |
| `normalize` | One gain for the mix and its stems so the loudest peak is -1 dBFS (keeps the stem balance). |

Outputs: `audio.wav` (+ `vocals.wav`, `instrumental.wav`), 24-bit PCM, 48 kHz stereo, written to a temp name then
renamed; each file entry has `role` and `duration`.

Progress: stages `planning`, `composing` (progress 0.03–0.75 by LM step, with `seconds_composed`), `rendering`
(0.75–0.97 by 40 s diffusion window per track). Cancellation is checked before every LM step (40–60 ms apart) and
before every diffusion window (a few seconds); worst case a few seconds.

Result metadata: `engine, model, quality, prompt, lyrics, levo_lyrics, levo_description, sections, instrumental,
vocal, seed, seconds, duration, truncated, bpm, key, time_signature, style_strength, weirdness, cfg, temperature,
top_k, diffusion_steps, reference_audio, stems, normalize, sample_rate, channels, license, license_note,
commercial_use (false), ignored, notes, lm_steps, frames, lyric_tokens, description_tokens, peak_vram_mb,
peak_reserved_mb, audio_stats {file: {peak_db, rms_db, clipped_fraction}}, timings {reference_s, compose_s, render_s,
total_s}`.

`/load` options: none. Park is supported (LM + decoder to host RAM; measured 7.8 s park, 3.0 s unpark).

## Measurements (2026-11-27, GPU 2, Tesla V100-PCIE-32GB, through the worker protocol)

| | |
|---|---|
| Load (cold, weights on the HDD) | 252 s (LM 187 s: reading the 12.9 GB fp32 model.pt; decoder 62 s cold / 18 s warm) |
| VRAM loaded, idle | 14.9 GB allocated, 15.2 GB nvidia-smi |
| VRAM peak, 98 s song | 19.7 GB allocated, 20.0 GB reserved, 20.3 GB nvidia-smi (with `expandable_segments`; without it the allocator grew to 32.1 GB reserved) |
| VRAM peak with reference_audio | 21.1 GB allocated |
| Host RAM (RSS) | 9.8 GB loaded, 11.4 GB after a reference job |
| Speed | 98 s song: 251 s (compose 243 s, render 8 s) = about 155 s of compute per minute of music; 60 s instrumental 158 s; 56 s song + stems (fast) 154 s, the two extra stem renders cost about 7 s; reference: +44 s the first time (loads the 1rvq encoder and htdemucs) |
| LM step | about 90 ms per token step (25 steps per second of audio + 250 delay steps), GPU utilisation only about 30-40 %: the upstream loop is launch/Python bound on this host |
| Park / unpark | 7.8 s / 3.0 s; parked RSS 18.2 GB, VRAM back to 0 allocated |
| Determinism | same seed + same spec = byte-identical WAV |
| Cancel | `/cancel` during composing ended the job at once (next LM step) |
| Lyrics (faster-whisper large-v3-turbo on the output) | the stems song, its vocals.wav and the reference song: every written line sung and recognisable; the 98 s song sang all lines but also invented an extra verse of gibberish before repeating the chorus (see known issues) |

### Known issues

- Speed: about 2.6x real time on a V100 (upstream reports RTF 0.82 on an H20). The LM loop syncs with the host every
  step (EOS check, repetition-penalty `unique`/`bincount`); CUDA graphs / a static KV cache would be the fix (upstream
  code change, not done).
- LeVo sometimes keeps singing after the written lyrics (an invented verse between the last chorus and the outro).
  Seen once in four songs, with `[Intro]` / `[Outro]` mapped to `-short`. Upstream examples use `-medium` sections;
  writing `[Intro medium]` / `[Outro medium]` or more sections may help. A different seed is the user's fix.
- The model cannot aim at a length: `seconds` is a cap (cut + 2 s fade, `truncated: true`). An instrumental with
  `seconds: null` runs until the model's own EOS (not measured; may be close to the 270 s maximum).
- The reference_audio path loads two more models (4.9 GB) on first use; they stay in host RAM afterwards.

## Tests

```
${MOONPIE_MUSIC_ENVS}/music-levo/bin/python -m pytest -p no:hydra_pytest workers/music-levo/tests -q   # all, fake engine
workers/.venv/bin/python -m pytest workers/music-levo/tests -q                                      # planning only
```
