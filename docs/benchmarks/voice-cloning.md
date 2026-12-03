# Voice cloning: one clip against a voice profile, for speech and singing

Measured on 29 November 2026 on the production machine (Tesla V100-PCIE 32 GB, fp32/fp16, no bf16, no flash-attn 2),
on GPUs no job was using (the jobs table showed nothing queued or running; production workers were not touched). The
scripts are in `scripts/voice-bench/` and use the workers' own code (`workers/voice/multiref.py`,
`workers/voice-cosyvoice/profile_prompt.py`, the music-voice worker's `SeedVCEngine` and `finetune.py`). What the
numbers changed in Moon-Pie is in [VOICE-PROFILES.md](../VOICE-PROFILES.md).

## How similarity is measured

**SIM** is the cosine between WavLM-base-plus-SV x-vectors (`microsoft/wavlm-base-plus-sv`), a speaker-verification
model none of the engines uses, so no engine is graded by its own encoder. A clip is compared with the centroid of the
speaker's held-out real recordings, never used as references. **Real** is what the speaker's own other recordings
score against that centroid: the ceiling. **WER** is faster-whisper large-v3-turbo against the text. Higher SIM is
closer; differences under about 0.005 are within noise at these sample sizes. WavLM-SV scores sit high for any
same-gender voice, so compare the gaps to the ceiling rather than the raw values.

## Speech

Test voices: 6 speakers of LibriSpeech test-clean (CC-BY-4.0): 1580, 237, 260, 4446, 5142, 61. For each, every other
utterance went into a reference pool until it held 120 s (22 to 31 clips, cleaned like a voice-profile sample); the
rest (55 to 80 clips) are held out: their even half makes the centroid, their odd half is "real". Each condition says
the same 8 Harvard sentences with the same seeds (48 clips per condition).

| Condition | What it is | SIM | WER |
|---|---|---|---|
| real | held-out recordings of the speaker | 0.965 | |
| Chatterbox, one 20 s recording | **before**: Moon-Pie's clone (Chatterbox reads its first 6 s / 10 s) | 0.934 | 0.8 % |
| Chatterbox, profile 30 s | mean speaker embeddings over the clips, prompt from the most typical one | 0.938 | 0.3 % |
| Chatterbox, profile 120 s | the same over 120 s | 0.936 | 0.3 % |
| CosyVoice 3, one 20 s recording | **before**: cross-lingual cloning (no transcript) | 0.915 | 1.0 % |
| CosyVoice 3, profile: best clip + transcript | zero-shot mode with the ASR transcript of the most typical clip | 0.942 | 0.3 % |
| CosyVoice 3, profile 120 s | the same, mean CAM++ embedding over the 120 s | **0.946** | 0.3 % |
| Chatterbox profile 30 s + Seed-VC pass (3 speakers) | zero-shot voice conversion after TTS | 0.927 (vs 0.928) | 1.1 % |
| Chatterbox profile 30 s + fine-tuned Seed-VC (3 speakers) | Seed-VC fine-tuned 300 steps on the 120 s pool, after TTS | 0.934 (vs 0.928) | 1.6 % |

Per speaker (SIM): Chatterbox one clip 0.949 / 0.931 / 0.919 / 0.915 / 0.945 / 0.946; CosyVoice profile 120 s
0.928 / 0.946 / 0.934 / 0.967 / 0.954 / 0.945 (speakers in the order above).

What follows:

- The transcript is what makes the difference for CosyVoice: with it, it clones in its real zero-shot mode (+0.027),
  and the mean embedding adds a little (+0.004). CosyVoice with a profile is the closest of everything tried, and
  closes 62 % of the gap between the old CosyVoice clone and the real speaker, 39 % of the old Chatterbox's.
- Chatterbox gains less from many clips (+0.002 to +0.004): its voice is set mostly by the prompt clip, which the
  profile picks well (the most typical one) but cannot lengthen. Words come out cleaner (WER 0.8 % to 0.3 %).
- More than 30 s did not help either engine measurably. The value of many recordings is choosing the best prompt,
  having transcripts, and averaging out one bad day, not the seconds themselves.
- A fine-tuned Seed-VC pass after TTS brought speech only +0.006 closer and made the words worse (WER 0.3 % to 1.6 %),
  at the cost of a second model per sentence: not used for speech.

So a voice profile speaks with CosyVoice 3 (zero-shot, transcript, mean embedding) when that worker is installed
(`generators.voices.profiles.speech_engine: auto`), else with Chatterbox and the mean embeddings.

## Singing

Test voice: VocalSet singer **f1** (Wilkins et al. 2018, CC-BY-4.0), a soprano. Her "profile" is a session like the
guided one, 147 s in all: 4 scales, 3 arpeggios, 4 held-note exercises, one verse ("Row, row, row your boat") and one
spoken clip; 132 s of it sung. Her other recordings are held out. Source vocals to convert: singer **f2**'s "Caro mio
ben" and "Dona nobis pacem" (straight and vibrato: 4 songs). The target is f1's own recordings of the same two songs:
each converted song is compared with the centroid of her recordings of the *other* songs (the same leave-one-out as
"real f1"), so melody and words are matched for every row. Seed-VC 44.1 kHz singing model, 30 steps, guidance 0.7,
pitch unchanged.

| Condition | What it is | SIM |
|---|---|---|
| real f1 | her own recordings of the songs | 0.971 |
| f2 unconverted | the other singer, untouched | 0.908 |
| speech reference | **before**: Seed-VC zero-shot from her spoken clip (what a single-clip voice gave) | 0.942 |
| sung reference | the profile's sung reference (best singing, up to 25 s) | 0.955 |
| sung reference + mean style | the speaker style averaged over the 12 sung clips | 0.951 |
| voice model 600 steps (+ style) | fine-tuned on the session, about 90 passes over it | 0.936 (0.950) |
| voice model 150 steps | fine-tuned, about 23 passes | 0.959 |
| **voice model 150 steps + mean style** | | **0.964** |

What follows:

- Singing to it beats speaking to it: the sung reference alone closes 45 % of the gap the speech reference left.
- A voice model trained briefly on the person's singing closes 76 % of it (0.942 to 0.964 against a ceiling of
  0.971). Trained too long on a small session it over-fits and ends further away than no training (600 steps:
  0.936). Moon-Pie therefore trains about 20 passes over the recordings by default (100 to 1500 steps), and uses the
  mean style only together with a voice model.
- Training on 147 s took 154 s for 150 steps (about 1 step a second at batch 2, fp32) and 9.4 GB of GPU memory on top
  of the worker's 2.4 GB; a voice model is 393 MB.

The range measured from her session with the voice worker's `check_sample` op (pYIN): **B3 to F♯5, comfortable C4
to C♯5, soprano**.

## The sung demo

An ACE-Step 1.5 XL song (45 s, written for "soprano voice, warm, female vocals", seed 2026), and a second one for "deep
baritone male vocals" (seed 77), each sung in f1's voice through the real music-voice worker
(`workers/dev/run_job.py`), once as before (her spoken clip only) and once with her profile (sung reference, 12 style
clips, the 150-step voice model, her range). SIM of the converted vocal stem against her real songs:

| Song | Vocal line | Before | With the profile | Key matching |
|---|---|---|---|---|
| soprano folk ballad | D♯4 to A4 (tessitura) | 0.868 | **0.939** | already inside her range: unchanged |
| baritone country ballad | F♯3 to F4 | 0.816 | **0.927** | below her lowest note: moved up an octave (band unchanged) |

Before, the baritone line stayed at F♯3, below anything she sings; with her range it is sung at F♯4 to F5. Conversion
of a 45 s song took 39 s (separation 3 s, conversion 35 s) on one V100. The files are kept outside the repository, on the test machine
(`voice-bench/demo/` in the training scratch directory: `0-test-singer-f1-real.mp3` … `6-baritone-after-moved-into-range.mp3`).

## Reproduce

```sh
# data: LibriSpeech test-clean (openslr/librispeech_asr, clean/test/0000.parquet) and VocalSet (Bill13579/vocalset-mirror,
# data/train-00000-of-00006.parquet) unpacked into <data>/libri/<speaker>/*.flac + meta.json and <data>/vocalset/f1|f2/*.wav
python3 scripts/voice-bench/prepare_speech.py <data> 120
CUDA_VISIBLE_DEVICES=1 <avatar-voice env>/bin/python scripts/voice-bench/bench_chatterbox.py <data> <data>/out
CUDA_VISIBLE_DEVICES=2 MOONPIE_COSYVOICE_MODEL=... MOONPIE_COSYVOICE_SRC=... <voice-cosyvoice env>/bin/python scripts/voice-bench/bench_cosyvoice.py <data> <data>/out
WAVLM_PATH=<wavlm-base-plus-sv snapshot> <avatar-voice env>/bin/python scripts/voice-bench/score.py <data> <data>/out
<music-voice env>/bin/python workers/music-voice/finetune.py --data <data>/sing/f1/session --out <data>/sing/f1/ft150 --steps 150 \
  --models <music models>/seed-vc --source <runtime>/src/seed-vc
MUSIC_VOICE_MODELS=... SEEDVC_SRC=... WAVLM_PATH=... <music-voice env>/bin/python scripts/voice-bench/bench_singing.py <data> <data>/sing-out --checkpoint <data>/sing/f1/ft150/voice_model.pth
python3 scripts/voice-bench/check_samples.py --gpu 2 --kind singing --out <data>/checks-f1 <data>/sing/f1/session/*.wav
node scripts/voice-bench/range.mjs <data>/checks-f1/checks.json
```

## Models considered

Kept: **Chatterbox** and **CosyVoice 3** (already installed; MIT and Apache-2.0) with profile conditioning, and
**Seed-VC** (GPL-3.0, separate process) fine-tuned per voice for singing. Not adopted: IndexTTS-2 (non-commercial; it
reads one reference), F5-TTS and XTTS-v2 (non-commercial weights), Fish-Speech / OpenAudio (CC-BY-NC-SA),
GPT-SoVITS (strong few-shot fine-tuning, MIT, but a new environment and trainer for a gain the CosyVoice profile
already gives most of), RVC (per-singer training needs more singing than a guided session; Seed-VC's own evaluation
puts it at similar or lower speaker similarity). Reference-conditioned singing inside ACE-Step or LeVo was not used:
neither takes a timbre reference for the singer (ACE's `reference_audio` steers style, LeVo's prompt audio steers
genre), so conversion of the generated vocal stays the way to a person's voice.
