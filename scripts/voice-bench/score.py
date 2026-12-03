"""Score benchmark outputs: speaker similarity (WavLM-SV cosine to the speaker's held-out centroid) and WER.

  python score.py <data dir> <out dir> [conditions]   (voice worker env: transformers + faster-whisper)

Every condition directory under <out> holds <speaker>/<n>.wav for the sentences in <out>/texts.json. The held-out
recordings of a speaker are split in two: the even ones make the centroid, the odd ones are scored as "real" (the
ceiling a perfect clone would reach). Prints a table and writes <out>/scores.json.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import metrics  # noqa: E402


def main() -> None:
    data, out = Path(sys.argv[1]), Path(sys.argv[2])
    texts = json.loads((out / "texts.json").read_text())
    split = json.loads((data / "speech" / "split.json").read_text())
    conditions = sys.argv[3].split(",") if len(sys.argv) > 3 else sorted(p.name for p in out.iterdir() if p.is_dir())
    centroids = {s: metrics.centroid([h["file"] for h in v["heldout"][::2]]) for s, v in split.items()}
    scores: dict = json.loads((out / "scores.json").read_text()) if (out / "scores.json").exists() else {}
    real = scores.get("real") or {}
    if not real:
        for s, v in split.items():
            sims = [metrics.cosine(metrics.embed(h["file"]), centroids[s]) for h in v["heldout"][1::2][:8]]
            real[s] = {"sim": float(np.mean(sims)), "wer": None}
        scores["real"] = real
    for condition in conditions:
        if condition == "real":
            continue
        rows = {}
        for s in split:
            d = out / condition / s
            if not d.exists():
                continue
            sims, wers = [], []
            for i, text in enumerate(texts):
                f = d / f"{i}.wav"
                if not f.exists():
                    continue
                sims.append(metrics.cosine(metrics.embed(str(f)), centroids[s]))
                wers.append(metrics.wer(text, metrics.transcribe(str(f))))
            if sims:
                rows[s] = {"sim": float(np.mean(sims)), "wer": float(np.mean(wers))}
        scores[condition] = rows
    (out / "scores.json").write_text(json.dumps(scores, indent=1))
    print(f"{'condition':<22} {'SIM':>6} {'WER %':>6}  per speaker SIM")
    for condition, rows in scores.items():
        if not rows:
            continue
        sim = np.mean([r["sim"] for r in rows.values()])
        w = [r["wer"] for r in rows.values() if r["wer"] is not None]
        print(f"{condition:<22} {sim:6.3f} {(100 * np.mean(w)) if w else float('nan'):6.1f}  "
              + " ".join(f"{s}:{r['sim']:.3f}" for s, r in rows.items()))


if __name__ == "__main__":
    main()
