# voice-cosyvoice worker

Fun-CosyVoice 3.0 (`FunAudioLLM/Fun-CosyVoice3-0.5B-2512`) as a speech engine of `POST /v1/audio/speech`
(`engine: "cosyvoice"`). What it adds over Kokoro and Chatterbox:

- **Emotion and style by a written instruction** (`instruct`), CosyVoice 3's instruct mode. The instructions it was
  trained with work best (`cosyvoice/utils/common.py`): very happy, very sad, very angry, as loudly as possible, a
  very soft voice, as slowly or as fast as possible, and 17 Chinese dialects. Other wording is best-effort.
- **Inline vocal tags** that are tokens of its tokenizer: `[breath]`, `[quick_breath]`, `[laughter]`, `[cough]`,
  `[sigh]`, `[noise]`, `[lipsmack]`, `<laughter>…</laughter>`, `<strong>…</strong>`. The server's markup keeps them
  for this engine and turns `*word*` into `<strong>word</strong>`.
- **Zero-shot cloning** from a library voice (`sample`), across languages: Chinese, English, Japanese, Korean,
  German, Spanish, French, Italian, Russian (read from the text). Without a sample it speaks with the CosyVoice
  repository's `asset/zero_shot_prompt.wav` (a Chinese female voice).

Licence: Apache-2.0 for the code and the weights. `commercial_use: yes`.

## Why a worker of its own

CosyVoice pins torch 2.3.1 and transformers 4.51; the voice worker runs torch 2.6. The worker subclasses
`workers/voice/worker.py` (`VoiceWorker`), so the speech op is the same: text parts (at most 400 characters here),
markup pieces with pauses and speed, seeds, the effects chain (speed is a Rubber Band time-stretch, pitch, tone,
gain), silence trim, loudness and every output format.

How a piece is spoken: the text is normalised by CosyVoice's own frontend (wetext; ttsfrd is not installed), then
- with an instruction: `inference_instruct2(text, "You are a helpful assistant. <instruct><|endofprompt|>", sample)`;
- without: `inference_cross_lingual("You are a helpful assistant.<|endofprompt|>" + text, sample)` (no transcript of
  the sample is needed).

The output (24 kHz) goes through the shared effects chain.

## Files

| Root | Path | What |
|---|---|---|
| `${MOONPIE_VOICE_ENVS}` | `voice-cosyvoice/` | micromamba env, Python 3.10, `requirements.txt` (its `pip freeze`) |
| `${MOONPIE_VOICE_MODELS}` | `cosyvoice/src/` | `git clone --recursive https://github.com/FunAudioLLM/CosyVoice` at `074ca6dc9e80` (with `third_party/Matcha-TTS`) |
| `${MOONPIE_VOICE_MODELS}` | `cosyvoice/Fun-CosyVoice3-0.5B-2512/` | `snapshot_download` of the weights at `29e01c4e8d00` |

Both roots default under `${MOONPIE_RUNTIME}` (`workers/README.md`). Environment variables set by the manifest:
`MOONPIE_COSYVOICE_MODEL`, `MOONPIE_COSYVOICE_SRC`, `HF_HUB_OFFLINE=1`, `MODELSCOPE_OFFLINE=1`. Optional:
`MOONPIE_COSYVOICE_DEFAULT_VOICE` (another default voice WAV).

Load options: `{"fp16": true}` (off by default: fp16 on a V100 is untested here).

## Ops

- `speech`: the voice worker's speech op (README there) with the fields of `manifest.json`: `instruct` is new;
  `sample` is the voice; the Chatterbox and Kokoro fields are not accepted.
- `voices`: `{engine, languages, tags, default_voice}` (no model needed).

## Voice profiles

With `references` (a voice profile's speech recordings with their transcripts), the worker clones in CosyVoice's
zero-shot mode instead of cross-lingually: the most typical recording of 3 to 15 s with a transcript is the prompt (its
text goes in after `You are a helpful assistant.<|endofprompt|>`), and the LM and flow speaker embedding is the mean
CAM++ embedding of all recordings (`profile_prompt.py`). The speaker is registered once per set of files in the model's
speaker table (at most 16 kept). Measured: speaker similarity 0.915 (one clip, cross-lingual) to 0.946
(`docs/benchmarks/voice-cloning.md`). A style instruction (`instruct`) still uses the single sample.

## Measured

Deferred to daytime (quiet hours): load time, VRAM (`vram_mb: 6000` is an estimate), real-time factor, a clone
from the reference sample, and the effect of the instructions on length, level and pitch.
