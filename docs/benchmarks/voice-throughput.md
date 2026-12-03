# Voice throughput: several Chatterbox copies on one GPU

Measured on 1 December 2026 on the production machine (Tesla V100-PCIE 32 GB, Xeon E5-2699 v3 at 2.3 GHz), on GPU 3,
which no job was using; production workers were not touched. Scripts: `scripts/voice-bench/chatterbox_throughput.sh`
(runs N copies at once), `chatterbox_throughput.py` (one copy) and `chatterbox_throughput_wer.py` (the transcripts).
What the numbers changed in Moon-Pie: `pool.models.voice.copies` and the speed patches in `workers/voice/cb_engine.py`
(see `workers/voice/README.md`, "Concurrency").

## Why one job leaves the GPU idle

About 80% of a Chatterbox job is T3 writing speech tokens, one token per step, at batch 2 (the text and its CFG copy).
Each step is a little GPU work wrapped in Python: the logit processors, a GPU-to-CPU sync for the end-of-speech check,
a tqdm redraw, and attention weights requested from all 30 layers (which turns off PyTorch's fused attention). The
worker logs showed a median of 23 steps/s. `nvidia-smi dmon` shows the GPU busy about 21% of the time: the Python
thread is the limit, not the GPU. Copies in threads of one process would share that thread's interpreter lock, so each
extra copy runs in a process of its own.

## Method

Each copy is a separate process with its own `ChatterboxTTS` on the same GPU, loaded and warmed before a common start.
Each speaks the same 8 English sentences of about 200 characters (about 70 s of audio per copy) with fixed seeds and
the built-in voice. **Throughput** is the seconds of audio from all copies over the wall time. **RTF** is a copy's own
time over its audio: what one job feels. **WER** is faster-whisper large-v3-turbo against the text, over every clip.

"Patched" adds the two changes in `cb_engine.speed_patches()`: no attention weights for the English model (it never
reads them; Multilingual does and keeps them) and no per-token progress bar.

## Results

| Copies | Patched | Throughput (audio s / s) | vs 1 copy | RTF per copy | GPU busy | WER |
|---|---|---|---|---|---|---|
| 1 | no | 0.75 | 1.0x | 1.33 | 21% | 1.4% |
| 2 | no | 1.60 | 2.1x | 1.13 to 1.25 | 89% | 2.1% |
| 3 | no | 2.12 | 2.8x | 1.31 to 1.43 | 93% | 1.8% |
| 4 | no | 2.62 | 3.5x | 1.40 to 1.52 | 95% | 1.9% |
| 1 | yes | 0.96 | 1.27x | 1.04 | 28% | 1.4% |
| 2 | yes | 1.63 | 2.2x | 1.14 to 1.23 | 91% | 1.9% |
| 3 | yes | 2.37 | 3.2x | 1.20 to 1.25 | 96% | 1.5% |
| 4 | yes | 2.72 | 3.6x | 1.41 to 1.46 | 95% | 1.8% |

- Every run produced the same total audio length (the seeds fix the takes); the patches changed no clip's length.
- The WER differences are within the model's sampling noise (most errors are spellings such as "meters" for "metres"
  and "7" for "seven"); patched and unpatched copies make the same kinds of slips.
- Each copy took 3.4 GB of VRAM allocated by PyTorch at its peak; with its CUDA context about 3.6 GB on `nvidia-smi`,
  and about 1.9 GB of host RAM. The manifest reserves 4000 MiB and 2500 MiB per extra copy.
- Gains flatten after 3 to 4 copies (the GPU is then busy about 95% of the time).

## Through the worker

The voice worker with `MOONPIE_VOICE_CHATTERBOX_ENGINES=3` (its own copy plus two engine processes), on GPU 3, sent
`speech` jobs of about 190 characters over its own HTTP API:

| Jobs at once | Wall | Audio | Audio s / s |
|---|---|---|---|
| 1 | 8.1 s | 7.6 s | 0.94 |
| 3 | 9.5 s | 23.0 s | 2.41 |
| 4 | 17.9 s | 30.6 s | 1.71 (the fourth waited for a free copy) |

The same seed gave the same take length whichever copy spoke it. Unloading the worker ended the engine processes and
returned the GPU to its state before the test.

## Fast token loop (`cb_fast.py`, `MOONPIE_VOICE_CB_FAST=1`)

Measured on 1 December 2026, same machine, on GPU 2 (no job was using it; production workers untouched), with the
same scripts: `chatterbox_throughput.sh` modes `fast` (the speed patches above, what production runs), `loop` (those
plus the fast loop) and `loop16` (the fast loop with fp16 matrix products, `MOONPIE_VOICE_CB_FP16=1`).

Why the loop was the limit: on this CPU one PyTorch operation costs about 17 us to launch, and a stock token step is
about 1000 of them (35 ms for the backbone alone; its GPU work is a few ms). Removing the per-step syncs and `torch.cat`
of the history (the first idea) changed almost nothing (27.8 vs 27.7 tokens/s). What helped: running the Llama step
as plain tensor operations (39 tokens/s) and replaying everything between two attention calls from CUDA graphs
captured once per model (97 tokens/s; fp16 113 tokens/s), measured on one 224-token sentence.

| Copies | Loop | Throughput (audio s / s) | vs `fast`, same copies | RTF per copy | GPU busy | Peak VRAM per copy | WER |
|---|---|---|---|---|---|---|---|
| 1 | fast (today) | 0.92 | 1.0x | 1.08 | 28% | 3.42 GB | 1.4% |
| 1 | loop | 2.70 | 2.9x | 0.37 | 82% | 3.25 GB | 1.8% |
| 1 | loop16 | 3.12 | 3.4x | 0.32 | 84% | 4.15 GB | 1.4% |
| 3 | fast (today) | 2.38 | 1.0x | 1.15 to 1.27 | 92% | 3.42 GB | 2.0% |
| 3 | loop | 2.78 | 1.17x | 1.07 to 1.08 | 97% | 3.25 GB | 2.1% |
| 3 | loop16 | 3.15 | 1.32x | 0.94 to 0.96 | 96% | 4.15 GB | 2.0% |

- **Same tokens.** The fp32 fast loop gives the stock loop's speech tokens for the same seed: checked token for token
  on the V100 for 10 seeds with the real model (and in `workers/voice/tests/test_cb_fast.py` against the stock loop on
  the CPU), and every one of the 32 benchmark clips has the stock clip's exact length. The CUDA graphs are compared
  with the eager step bit for bit when they are made, and are not used if anything differs.
- **Same audio, up to the vocoder's per-process noise.** In one process, stock and fast audio for the same seed differ
  by at most 2e-6 (as much as two stock runs differ: GPU kernels are not bit-exact). Across processes the waveforms
  differ more, for the stock loop too: S3Gen draws a fixed noise buffer (`flow_matching.py`, `rand_noise`) unseeded
  when the model loads. That noise, not the loop, is why the WER of the same tokens moves between 1.4% and 2.1%
  (one clip read "a row of sunflowers" as "heroic sunflowers" in some processes); all runs are in the 1.4 to 2.1%
  band measured before.
- **fp16** changes the tokens (2 of 24 clips in the 3-copy run came out 0.1 to 0.2 s longer or shorter), keeps the WER
  in the same band, and needs 0.9 GB more VRAM per copy (an fp16 copy of the backbone). Nobody has listened to its
  clips yet.
- With the fast loop one copy keeps the GPU about 82% busy, so extra copies add little (3 copies: 2.78 vs 2.70
  audio s/s): one fast copy does what three stock copies did, in about 7 GB less VRAM and 4 GB less host RAM, and each
  job is about three times faster (RTF 0.37 instead of 1.08).

**Recommendation.** The fp32 fast loop is a clear win with unchanged tokens: turn it on with
`pool.models.voice.spawn.env: {"MOONPIE_VOICE_CB_FAST": "1"}` after one check through the worker (the speech API
with Kokoro and listening in the same process, since the graphs are captured while other threads may use the GPU),
and then lower `pool.models.voice.copies` from 3 to 1 or 2. It stays off by default in the code until that check.
Leave fp16 off until a listening check of 10 clips; it adds 13 to 15% on top.
