"""Errors a worker may raise from run(); each maps to one `error` event (see PROTOCOL.md, "Error codes")."""
from __future__ import annotations


class JobError(Exception):
    """A job failure with a stable machine-readable code and a message that is safe to show to the API client."""

    def __init__(self, message: str, code: str = "failed", retryable: bool = False, http_status: int | None = None,
                 fatal: bool = False):
        super().__init__(message)
        self.message = message
        self.code = code
        self.retryable = retryable
        # The HTTP status the public API should answer with when it maps this error (legacy parity: 404/409/422/507).
        self.http_status = http_status
        # fatal: the worker process is no longer trustworthy and exits right after reporting this error.
        self.fatal = fatal


class SpecError(JobError):
    """The job spec is invalid (the legacy services answered 422)."""

    def __init__(self, message: str, field: str | None = None, http_status: int = 422):
        super().__init__(message, code="invalid_spec", retryable=False, http_status=http_status)
        self.field = field


class Cancelled(JobError):
    """Raised by ctx.check_cancelled() once POST /cancel/{job} (or a dropped /run stream) asked the job to stop."""

    def __init__(self, message: str = "Cancelled"):
        super().__init__(message, code="cancelled", retryable=False)


class OutOfMemory(JobError):
    """GPU memory ran out; the scheduler may retry on a GPU with more free VRAM (legacy: HTTP 507 from /bake)."""

    def __init__(self, message: str):
        super().__init__(message, code="out_of_memory", retryable=True, http_status=507)
