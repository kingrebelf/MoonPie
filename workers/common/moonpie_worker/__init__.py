"""moonpie_worker: the shared runtime of every Moon-Pie model worker.

A worker is one process on one GPU (or a GPU pair) that loads one model and runs the jobs the Moon-Pie scheduler hands
it over loopback HTTP. The wire contract is specified in workers/PROTOCOL.md; this package is its only implementation.

    from moonpie_worker import Worker, main

    class MyWorker(Worker):
        def load(self, options, report): ...
        def run(self, job, ctx): ...
        def unload(self): ...

    if __name__ == "__main__":
        main(MyWorker)
"""
from .errors import Cancelled, JobError, SpecError
from .context import Job, JobContext
from .worker import Check, Worker
from .cli import main

PROTOCOL_VERSION = "1"
__version__ = "1.0.0"

__all__ = ["Worker", "Job", "JobContext", "JobError", "SpecError", "Cancelled", "Check", "main",
           "PROTOCOL_VERSION", "__version__"]
