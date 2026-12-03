"""Split LibriSpeech test-clean speakers into reference pools and held-out recordings for the cloning benchmark.

Input: <data>/libri/meta.json ({speaker: [{file, text}]}, written when the parquet was unpacked). Output:
<data>/speech/<speaker>/refs/NN.wav (24 kHz mono, trimmed and evened out like a voice-profile sample),
<data>/speech/<speaker>/heldout/*.flac (untouched), and <data>/speech/split.json.

Usage: python prepare_speech.py <data dir> [pool seconds = 120]
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path


def seconds(path: Path) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                         capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


def main() -> None:
    data = Path(sys.argv[1])
    pool = float(sys.argv[2]) if len(sys.argv) > 2 else 120.0
    meta = json.loads((data / "libri" / "meta.json").read_text())
    split = {}
    for speaker, rows in sorted(meta.items()):
        rows = sorted(rows, key=lambda r: r["file"])
        out = data / "speech" / speaker
        shutil.rmtree(out, ignore_errors=True)
        (out / "refs").mkdir(parents=True)
        (out / "heldout").mkdir()
        refs, held, total = [], [], 0.0
        # Every other clip goes to the pool until it holds `pool` seconds, so pool and held-out span the same chapters.
        for i, row in enumerate(rows):
            src = data / row["file"] if not Path(row["file"]).is_absolute() else Path(row["file"])
            if i % 2 == 0 and total < pool:
                dst = out / "refs" / f"{len(refs):02d}.wav"
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-ac", "1", "-ar", "24000", "-af",
                                "highpass=f=70,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1:"
                                "stop_periods=-1:stop_duration=0.4:stop_threshold=-45dB,loudnorm=I=-20", str(dst)], check=True)
                total += seconds(dst)
                refs.append({"file": str(dst), "text": row["text"], "seconds": round(seconds(dst), 2)})
            else:
                dst = out / "heldout" / Path(src).name
                shutil.copyfile(src, dst)
                held.append({"file": str(dst), "text": row["text"]})
        split[speaker] = {"refs": refs, "heldout": held, "pool_seconds": round(total, 1)}
        print(speaker, len(refs), "refs", round(total, 1), "s;", len(held), "held out")
    (data / "speech" / "split.json").write_text(json.dumps(split, indent=1))


if __name__ == "__main__":
    main()
