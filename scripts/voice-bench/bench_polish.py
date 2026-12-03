"""Does a Seed-VC pass after TTS bring speech closer to the speaker? Converts a speech condition's outputs (e.g.
out/multi30/<speaker>/*.wav from bench_chatterbox.py) with the music-voice engine, zero-shot and with a voice model
fine-tuned on the speaker's reference pool (speech/<speaker>/ft300/voice_model.pth from finetune.py). Writes
out/<condition>+vc/ and out/<condition>+vcft/; score them with score.py.

  CUDA_VISIBLE_DEVICES=1 MUSIC_VOICE_MODELS=... SEEDVC_SRC=... python bench_polish.py <data> <out> multi30 260,1580,4446
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path[:0] = [str(ROOT / "workers" / "music-voice"), str(ROOT / "workers" / "common")]


def main() -> None:
    import soundfile as sf
    import worker as W

    data, out, condition, speakers = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4].split(",")
    split = json.loads((data / "speech" / "split.json").read_text())
    engine = W.SeedVCEngine(W.models_dir(), W.source_dir())
    engine.load({}, lambda *a, **k: None)
    hooks = W.Hooks(stage=lambda *a: None, progress=lambda *a: None, cancelled=lambda: False)

    def read44(path):
        audio, rate = W.read_audio(Path(path))
        return W.resample(W.to_mono(audio), rate, W.SR)

    for speaker in speakers:
        refs = [read44(r["file"]) for r in split[speaker]["refs"]]
        prompt = W.prepare_reference(np.concatenate([np.concatenate([r, np.zeros(W.SR // 4, np.float32)]) for r in refs])[: 25 * W.SR], W.SR)
        ckpt = data / "speech" / speaker / "ft300" / "voice_model.pth"
        for tag, checkpoint in (("vc", None), ("vcft", str(ckpt) if ckpt.exists() else None)):
            if tag == "vcft" and checkpoint is None:
                continue
            dst = out / f"{condition}+{tag}" / speaker
            dst.mkdir(parents=True, exist_ok=True)
            for wav in sorted((out / condition / speaker).glob("[0-9]*.wav")):
                plan = {"seed": 7, "quality": "high", "steps": 30, "cfg_rate": 0.7, "pitch": 0, "reference_sung": True,
                        "checkpoint": checkpoint, "style_clips": refs[:20]}
                result = engine.convert(read44(wav), prompt, plan, hooks)
                sf.write(dst / wav.name, result["audio"], W.SR)
            print(speaker, tag, "done", flush=True)
    engine.use_checkpoint(None)


if __name__ == "__main__":
    main()
