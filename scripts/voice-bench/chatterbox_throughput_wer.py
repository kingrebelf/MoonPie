"""Transcribe every benchmark wav with faster-whisper and report word error rate per run. usage: wer.py <runs_dir>"""
import json, re, sys
from pathlib import Path
from faster_whisper import WhisperModel

runs = Path(sys.argv[1])
m = WhisperModel("large-v3-turbo", device="cuda", compute_type="float16")


def words(s):
    return re.sub(r"[^a-z0-9' ]", " ", s.lower().replace("-", " ")).split()


def edits(a, b):
    d = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, d[0] = d[0], i
        for j, y in enumerate(b, 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (x != y))
    return d[-1]


summary = {}
for run in sorted(p for p in runs.iterdir() if p.is_dir() and p.name != "smoke"):
    err = tot = 0
    worst = (0, "")
    for rf in sorted(run.glob("result.*.json")):
        for r in json.load(open(rf))["rows"]:
            segs, _ = m.transcribe(str(run / r["wav"]), language="en", beam_size=5)
            hyp = " ".join(s.text for s in segs)
            ref = words(r["text"])
            e = edits(ref, words(hyp))
            err += e; tot += len(ref)
            if e / len(ref) > worst[0]:
                worst = (round(e / len(ref), 3), f'{r["wav"]}: {hyp.strip()[:160]}')
    summary[run.name] = {"wer": round(err / tot, 4), "worst": worst}
    print(run.name, summary[run.name], flush=True)
(runs / "wer.json").write_text(json.dumps(summary, indent=1))
