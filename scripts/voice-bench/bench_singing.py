"""Singing in someone's voice: what Moon-Pie did before voice profiles (Seed-VC zero-shot from a speech clip) against a
voice profile (sung reference, mean style over the sung clips, a voice model fine-tuned on them).

Test voice: VocalSet singer f1 (CC-BY-4.0, Wilkins et al. 2018). Her "session" (prepared by hand: ~2.5 min of scales,
arpeggios, held notes, one song and one spoken clip, like the guided recording) is the profile; her other recordings
are held out: the songs caro/dona are the "real" ceiling, the remaining exercises make her centroid. The source vocals
to convert are singer f2's caro and dona (same melodies, another singer); her untouched vocals are the floor.

Runs the music-voice worker's own engine (workers/music-voice/worker.py SeedVCEngine) in its env:
  CUDA_VISIBLE_DEVICES=2 python bench_singing.py <data dir> <out dir> [--checkpoint <voice_model.pth>]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path[:0] = [str(ROOT / "workers" / "music-voice"), str(ROOT / "workers" / "common"), str(HERE)]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("data")
    ap.add_argument("out")
    ap.add_argument("--checkpoint", default=None)
    ap.add_argument("--conditions", default="zs-speech,zs-sung,zs-sung-style,ft-sung-style")
    ap.add_argument("--score-only", action="store_true", help="score the conditions already in <out>")
    ap.add_argument("--tag", default="", help="suffix of the ft condition names (several checkpoints)")
    args = ap.parse_args()
    import soundfile as sf
    import worker as W   # the music-voice worker module
    import metrics

    data, out = Path(args.data), Path(args.out)
    f1 = data / "vocalset" / "f1"
    session = sorted((data / "sing" / "f1" / "session").glob("*.wav"))
    sung = [p for p in session if "spoken" not in p.name]
    spoken = [p for p in session if "spoken" in p.name]
    used = {p.name for p in session}
    held_songs = sorted(f1.glob("f1_caro_*.wav")) + sorted(f1.glob("f1_dona_*.wav"))
    centroid_files = [p for p in sorted(f1.glob("*.wav")) if p.name not in used and p not in held_songs
                      and ("_long_" in p.name or "arpeggios" in p.name or "scales" in p.name)][::3]
    sources = sorted((data / "vocalset" / "f2").glob("f2_caro_*.wav")) + sorted((data / "vocalset" / "f2").glob("f2_dona_*.wav"))

    def read44(path: Path):
        audio, rate = W.read_audio(path)
        return W.resample(W.to_mono(audio), rate, W.SR)

    # The profile's sung reference, built like the server's <id>.sung.wav: best sung clips (song first), up to 25 s.
    order = sorted(sung, key=lambda p: (0 if "_row_" in p.name else 1 if "_long_" in p.name else 2, p.name))
    sung_ref = np.concatenate([np.concatenate([read44(p), np.zeros(W.SR // 4, np.float32)]) for p in order])[: 25 * W.SR]
    speech_ref = read44(spoken[0])
    styles = [read44(p) for p in order]
    references = {"zs-speech": (W.prepare_reference(speech_ref, W.SR), False, None, False),
                  "zs-sung": (W.prepare_reference(sung_ref, W.SR), True, None, False),
                  "zs-sung-style": (W.prepare_reference(sung_ref, W.SR), True, None, True),
                  "ft-sung": (W.prepare_reference(sung_ref, W.SR), True, args.checkpoint, False),
                  "ft-sung-style": (W.prepare_reference(sung_ref, W.SR), True, args.checkpoint, True)}
    conditions = [c for c in args.conditions.split(",") if c in references and (not c.startswith("ft-") or args.checkpoint)]
    names = {c: c + (args.tag if c.startswith("ft-") else "") for c in conditions}
    if not args.score_only:
        engine = W.SeedVCEngine(W.models_dir(), W.source_dir())
        engine.load({}, lambda *a, **k: None)
        hooks = W.Hooks(stage=lambda *a: None, progress=lambda *a: None, cancelled=lambda: False)
    for condition in ([] if args.score_only else conditions):
        ref, ref_sung, ckpt, use_style = references[condition]
        condition = names[condition]
        (out / condition).mkdir(parents=True, exist_ok=True)
        for src in sources:
            plan = {"seed": 1234, "quality": "high", "steps": 30, "cfg_rate": 0.7, "pitch": 0,
                    "reference_sung": ref_sung, "checkpoint": ckpt}
            if use_style:
                plan["style_clips"] = styles
            result = engine.convert(read44(src), ref, plan, hooks)
            sf.write(out / condition / src.name, result["audio"], W.SR)
        print(condition, "done", flush=True)
    if not args.score_only:
        engine.use_checkpoint(None)

    # Scores: WavLM-SV cosine (1) to the centroid of f1's own recordings of the same songs, leaving out the one with
    # the same name (same song, same style): real f1 gets the same leave-one-out, so content is matched for all;
    # (2) to the centroid of her held-out exercises (content-mismatched, for reference).
    songs = {p.name.split("_", 1)[1]: metrics.embed(str(p)) for p in held_songs}

    def loo(name: str) -> np.ndarray:
        others = [e for k, e in songs.items() if k != name.split("_", 1)[1]]
        c = np.mean(others, axis=0)
        return c / (np.linalg.norm(c) + 1e-9)

    exercises = metrics.centroid([str(p) for p in centroid_files])
    rows = {"real f1 (held-out songs)": [(metrics.cosine(e, loo("f1_" + k)), metrics.cosine(e, exercises)) for k, e in songs.items()],
            "source f2 (unconverted)": [(metrics.cosine(metrics.embed(str(p)), loo(p.name)), metrics.cosine(metrics.embed(str(p)), exercises)) for p in sources]}
    for condition in [names[c] for c in conditions]:
        rows[condition] = []
        for p in sources:
            e = metrics.embed(str(out / condition / p.name))
            rows[condition].append((metrics.cosine(e, loo(p.name)), metrics.cosine(e, exercises)))
    summary = {k: {"sim": round(float(np.mean([a for a, _ in v])), 4), "sim_exercises": round(float(np.mean([b for _, b in v])), 4),
                   "each": [round(float(a), 4) for a, _ in v]} for k, v in rows.items()}
    summary["setup"] = {"profile_seconds": round(sum(len(read44(p)) for p in session) / W.SR, 1),
                        "sung_seconds": round(sum(len(read44(p)) for p in sung) / W.SR, 1),
                        "centroid_clips": len(centroid_files), "sources": [p.name for p in sources],
                        "checkpoint": args.checkpoint}
    previous = json.loads((out / "singing-scores.json").read_text()) if (out / "singing-scores.json").exists() else {}
    previous.update(summary)
    (out / "singing-scores.json").write_text(json.dumps(previous, indent=1))
    for k, v in previous.items():
        if k != "setup":
            print(f"{k:<28} SIM songs {v['sim']:.3f}   exercises {v.get('sim_exercises', float('nan')):.3f}")


if __name__ == "__main__":
    main()
