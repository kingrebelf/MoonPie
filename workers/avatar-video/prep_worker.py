#!/usr/bin/env python3
"""Moon-Pie worker `avatar-prep`: the CPU ops of the Avatar studio (analyze, prepare) in their own process, so a
footage check never holds a GPU. Same code as workers/avatar-video/worker.py, manifest workers/avatar-prep/.

    MOONPIE_WORKER_TOKEN=... python workers/avatar-video/prep_worker.py --port 9481
"""
from __future__ import annotations

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE))

from moonpie_worker import Worker, main  # noqa: E402

from worker import AvatarVideoWorker  # noqa: E402


class AvatarPrepWorker(AvatarVideoWorker):
    def __init__(self):
        Worker.__init__(self, HERE.parent / "avatar-prep" / "manifest.json")
        self.gpu_lock = None
        self.lipsync = self.talk = self.enhancer = None
        self.loaded_at = None

    def load(self, options, report):
        report("ready", 1.0)
        return {"gpu": None}

    def unload(self) -> None:
        pass


if __name__ == "__main__":
    main(AvatarPrepWorker)
