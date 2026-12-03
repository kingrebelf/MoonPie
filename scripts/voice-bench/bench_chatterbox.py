"""Chatterbox cloning: one 20 s recording (what Moon-Pie did before voice profiles) against a voice profile's many
clips (workers/voice/multiref.py). Writes <out>/<condition>/<speaker>/<n>.wav; score them with score.py.

Run in the voice worker's env (avatar-voice) on a free GPU:
  CUDA_VISIBLE_DEVICES=1 python bench_chatterbox.py <data dir> <out dir> [conditions]
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "workers" / "voice"))

#: Harvard sentences (IEEE 1969, public domain): phonetically balanced, none of them in LibriSpeech.
SENTENCES = [
    "The birch canoe slid on the smooth planks.",
    "Glue the sheet to the dark blue background.",
    "It's easy to tell the depth of a well.",
    "These days a chicken leg is a rare dish.",
    "Rice is often served in round bowls.",
    "The juice of lemons makes fine punch.",
    "The box was thrown beside the parked truck.",
    "Four hours of steady work faced us.",
]
CONDITIONS = ["single20", "multi30", "multi120"]


def concat(files: list[str], dst: Path, limit: float) -> None:
    """The first clips joined into one recording of at most `limit` seconds (a single upload)."""
    lst = dst.with_suffix(".txt")
    lst.write_text("".join(f"file '{f}'\n" for f in files))
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(lst), "-t", str(limit),
                    "-ar", "24000", "-ac", "1", str(dst)], check=True)
    lst.unlink()


def pool(refs: list[dict], limit: float) -> list[str]:
    out, total = [], 0.0
    for r in refs:
        if total >= limit:
            break
        out.append(r["file"])
        total += r["seconds"]
    return out


def main() -> None:
    import numpy as np
    import soundfile as sf
    import torch
    from chatterbox.tts import ChatterboxTTS
    from multiref import prepare_multi_conditionals

    data, out = Path(sys.argv[1]), Path(sys.argv[2])
    conditions = sys.argv[3].split(",") if len(sys.argv) > 3 else CONDITIONS
    split = json.loads((data / "speech" / "split.json").read_text())
    model = ChatterboxTTS.from_pretrained(device="cuda")
    log = {}
    for condition in conditions:
        for speaker, s in split.items():
            dst = out / condition / speaker
            dst.mkdir(parents=True, exist_ok=True)
            if condition == "single20":
                one = dst / "reference.wav"
                concat([r["file"] for r in s["refs"]], one, 20.0)
                model.prepare_conditionals(str(one), exaggeration=0.5)
                info = {"references": 1}
            else:
                info = prepare_multi_conditionals(model, pool(s["refs"], float(condition[5:])), exaggeration=0.5)
            log[f"{condition}/{speaker}"] = info
            for i, text in enumerate(SENTENCES):
                torch.manual_seed(1000 + i)
                np.random.seed(1000 + i)
                wav = model.generate(text, exaggeration=0.5, cfg_weight=0.5, temperature=0.8)
                sf.write(dst / f"{i}.wav", wav.squeeze(0).cpu().numpy(), model.sr)
            print(condition, speaker, info, flush=True)
    (out / "texts.json").write_text(json.dumps(SENTENCES))
    (out / f"chatterbox-log-{'-'.join(conditions)}.json").write_text(json.dumps(log, indent=1))


if __name__ == "__main__":
    main()
