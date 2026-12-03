"""CosyVoice 3 cloning: one 20 s recording cross-lingually (what Moon-Pie did before voice profiles) against a voice
profile (workers/voice-cosyvoice/profile_prompt.py: the most typical clip with its transcript, zero-shot, and the mean
speaker embedding). Writes <out>/<condition>/<speaker>/<n>.wav; score them with score.py.

  CUDA_VISIBLE_DEVICES=2 MOONPIE_COSYVOICE_MODEL=... MOONPIE_COSYVOICE_SRC=... python bench_cosyvoice.py <data> <out>
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "workers" / "voice-cosyvoice"))
sys.path.insert(0, str(HERE))
SRC = Path(os.environ["MOONPIE_COSYVOICE_SRC"])
sys.path[:0] = [str(SRC), str(SRC / "third_party" / "Matcha-TTS")]

from bench_chatterbox import SENTENCES, concat, pool  # noqa: E402

CONDITIONS = ["cv-xling20", "cv-zs", "cv-zs-mean120"]


def typical(frontend, refs: list[dict]) -> dict:
    """The clip of 4 to 15 s whose CAM++ embedding is closest to the mean of all clips."""
    import torch
    e = torch.cat([frontend._extract_spk_embedding(r["file"]) for r in refs], dim=0)
    e = torch.nn.functional.normalize(e, dim=1)
    scores = e @ torch.nn.functional.normalize(e.mean(0, keepdim=True), dim=1).T
    ok = [i for i, r in enumerate(refs) if 4 <= r["seconds"] <= 15] or list(range(len(refs)))
    return refs[max(ok, key=lambda i: float(scores[i]))]


def main() -> None:
    import numpy as np
    import soundfile as sf
    import torch
    from cosyvoice.cli.cosyvoice import AutoModel
    from profile_prompt import END, SYSTEM, register_profile

    data, out = Path(sys.argv[1]), Path(sys.argv[2])
    conditions = sys.argv[3].split(",") if len(sys.argv) > 3 else CONDITIONS
    split = json.loads((data / "speech" / "split.json").read_text())
    model = AutoModel(model_dir=os.environ["MOONPIE_COSYVOICE_MODEL"], fp16=False)
    for condition in conditions:
        for speaker, s in split.items():
            dst = out / condition / speaker
            dst.mkdir(parents=True, exist_ok=True)
            if condition == "cv-xling20":
                one = dst / "reference.wav"
                concat([r["file"] for r in s["refs"]], one, 20.0)
                run = lambda text: model.inference_cross_lingual(f"{SYSTEM}{END}{text}", str(one), stream=False)  # noqa: E731
            else:
                best = typical(model.frontend, s["refs"])
                refs = pool(s["refs"], 120.0) if condition.endswith("120") else [best["file"]]
                spk = register_profile(model, best["file"], best["text"].lower().capitalize() + ".", refs)
                run = lambda text, spk=spk: model.inference_zero_shot(text, "", "", zero_shot_spk_id=spk, stream=False)  # noqa: E731
            for i, text in enumerate(SENTENCES):
                torch.manual_seed(1000 + i)
                np.random.seed(1000 + i)
                audio = np.concatenate([c["tts_speech"].squeeze(0).cpu().numpy() for c in run(text)])
                sf.write(dst / f"{i}.wav", audio, model.sample_rate)
            print(condition, speaker, flush=True)
    (out / "texts.json").write_text(json.dumps(SENTENCES))


if __name__ == "__main__":
    main()
