# voice-indextts worker (opt-in, non-commercial)

IndexTTS-2 (`IndexTeam/IndexTTS-2`) as a speech engine of `POST /v1/audio/speech` (`engine: "indextts"`).

## Licence: read first

| Part | Licence | Commercial use |
|---|---|---|
| IndexTTS-2 code (`index-tts/index-tts`) and weights | bilibili Model Use License Agreement | Royalty-free, including commercial use, but: a separate licence above 100 M monthly active users or RMB 1 bn yearly revenue; outputs may not be used to improve other AI models (except IndexTTS-2 itself and non-commercial models); high-risk uses excluded; Chinese law, Shanghai arbitration |
| MaskGCT semantic codec (`amphion/MaskGCT`, `semantic_codec/model.safetensors`), required | CC-BY-NC-4.0 | **No** |
| `facebook/w2v-bert-2.0` | MIT | yes |
| `nvidia/bigvgan_v2_22khz_80band_256x` | MIT | yes |
| `funasr/campplus` | Apache-2.0 | yes |

Because the MaskGCT codec is needed at every request, the engine as a whole is **non-commercial**: the manifest says
`commercial_use: "no"`, the installer leaves it off, and the Voice studio shows the licence before first use.

## What it adds

- **Explicit emotion**, in three ways:
  - `emotion`: a vector of 8 values 0..1: happy, angry, sad, afraid, disgusted, melancholic, surprised, calm. The
    worker biases and scales it like IndexTTS-2's own web UI (`normalize_emo_vec`: per-label bias, sum at most 0.8);
  - `emotion_text`: a description ("furious, about to shout"), turned into a vector by the bundled Qwen-based emotion
    model (`qwen0.6bemo4-merge`, part of the IndexTTS-2 weights);
  - `emotion_sample`: another recording whose emotion is copied (the server's `emotion_voice`, a library clone).
  
  `emotion_alpha` (0..1) scales it; `emotion_random` picks emotion prototypes at random. With none of them the
  emotion of the voice sample itself is used.
- **Cloning**: it always speaks with a voice sample (`sample`, required; the first 15 s are read). Chinese and
  English.
- GPT sampling: `temperature`, `top_p` (0.8), `top_k` (30), `num_beams` (3), `repetition_penalty` (1..20, default 10).

## Why a worker of its own

IndexTTS-2 pins torch 2.8 and transformers 4.52. The worker subclasses `workers/voice/worker.py` and reuses its
speech op (parts of at most 400 characters, markup pieces, seeds, effects, encoding). Output is 22.05 kHz,
resampled to 24 kHz before the shared effects chain.

Loading: `IndexTTS2(cfg_path, model_dir, use_fp16=True, use_cuda_kernel=False, use_deepspeed=False,
use_qwen_emo=True, aux_paths=...)`. The BigVGAN fused CUDA kernel is not compiled (no compiler needed); load
options `{"fp16": false}` and `{"emotion_text": false}` (skips the Qwen emotion model and refuses `emotion_text`).

## Files

| Root | Path | What |
|---|---|---|
| `${MOONPIE_VOICE_ENVS}` | `voice-indextts/` | micromamba env, Python 3.11, `requirements.txt` (its `pip freeze`) |
| `${MOONPIE_VOICE_MODELS}` | `indextts2/src/` | `git clone https://github.com/index-tts/index-tts` at `d9e41aac89fd` (no LFS) |
| `${MOONPIE_VOICE_MODELS}` | `indextts2/IndexTTS-2/` | the IndexTTS-2 weights |
| `${MOONPIE_VOICE_MODELS}` | `indextts2/w2v-bert-2.0/`, `MaskGCT/semantic_codec/`, `campplus/`, `bigvgan_v2_22khz_80band_256x/` | the auxiliary models (`aux_paths`) |

## Measured

Deferred to daytime (quiet hours): load time, VRAM (`vram_mb: 10000` is an estimate), real-time factor, a clone
from the reference sample, and the effect of the emotion vector on length, level and pitch.
