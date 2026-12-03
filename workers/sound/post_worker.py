#!/usr/bin/env python3
"""Moon-Pie worker `sound-post`: the CPU-only audio ops of `sound` (export, clip, peaks), without the MOSS model.

Downloads in another format (MP3, FLAC, OGG), clips and waveform peaks are ffmpeg and numpy work. Run by `sound`, they
waited for the 15 GB MOSS model to load on a GPU first (minutes). This worker has nothing to load and runs them at once.

    MOONPIE_WORKER_TOKEN=... python workers/sound/post_worker.py --port 9441
"""
from __future__ import annotations

import sys
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE))

from moonpie_worker import Check, SpecError, Worker, main  # noqa: E402

import audio_ops  # noqa: E402
from worker import SoundWorker  # noqa: E402

CPU_OPS = ("export", "clip", "peaks")


class SoundPostWorker(SoundWorker):
    supports_park = False

    def __init__(self):
        Worker.__init__(self, HERE / "manifest.post.json")
        self.pipe = None
        self.parked = False
        self.lock = threading.Lock()

    def load(self, options, report):
        report("no model: CPU audio ops", 1.0)
        return {"cpu_only": True}

    def unload(self) -> None:
        return None

    def health(self):
        return {"cpu_only": True}

    def self_check(self):
        import shutil
        return [Check("ffmpeg", shutil.which("ffmpeg") is not None, shutil.which("ffmpeg") or "not on PATH")]

    def check(self, op, spec):
        if op not in CPU_OPS:
            raise SpecError(f"sound-post runs only {', '.join(CPU_OPS)}", field="op")
        return super().check(op, spec)

    def run(self, job, ctx):
        if job.op not in CPU_OPS:
            raise SpecError(f"sound-post runs only {', '.join(CPU_OPS)}", field="op")
        return super().run(job, ctx)


if __name__ == "__main__":
    main(SoundPostWorker)
