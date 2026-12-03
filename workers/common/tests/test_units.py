"""Unit tests of the pieces that need no server: schema validation, JobContext, sysutil."""
from __future__ import annotations

import base64
import mmap
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from moonpie_worker import Cancelled, Job, JobContext, SpecError, sysutil  # noqa: E402
from moonpie_worker.schema import validate  # noqa: E402

SCHEMA = {"type": "object", "required": ["prompt"], "additionalProperties": False, "properties": {
    "prompt": {"type": "string", "minLength": 2, "maxLength": 10},
    "seed": {"type": ["integer", "null"], "minimum": 0, "default": 42},
    "width": {"type": "integer", "minimum": 256, "maximum": 1536, "multipleOf": 16, "default": 1024},
    "mode": {"type": "string", "enum": ["a", "b"], "default": "a"},
    "items": {"type": "array", "maxItems": 2, "default": [], "items": {"type": "object", "required": ["image"], "properties": {
        "image": {"anyOf": [{"type": "string"}, {"type": "object"}]}, "role": {"type": "string", "default": "subject"}}}},
}}


def test_defaults_are_applied_and_not_shared():
    a = validate({"prompt": "hi"}, SCHEMA)
    assert a == {"prompt": "hi", "seed": 42, "width": 1024, "mode": "a", "items": []}
    a["items"].append(1)
    assert validate({"prompt": "hi"}, SCHEMA)["items"] == []
    assert validate({"prompt": "hi", "seed": None}, SCHEMA)["seed"] is None
    assert validate({"prompt": "hi", "width": 512.0}, SCHEMA)["width"] == 512
    assert validate({"prompt": "hi", "items": [{"image": "x"}]}, SCHEMA)["items"] == [{"image": "x", "role": "subject"}]


@pytest.mark.parametrize("spec,field", [
    ({}, "prompt"), ({"prompt": "x"}, "prompt"), ({"prompt": "x" * 11}, "prompt"), ({"prompt": 5}, "prompt"),
    ({"prompt": "hi", "seed": -1}, "seed"), ({"prompt": "hi", "seed": True}, "seed"),
    ({"prompt": "hi", "width": 255}, "width"), ({"prompt": "hi", "width": 1000}, "width"),
    ({"prompt": "hi", "width": 512.5}, "width"), ({"prompt": "hi", "mode": "c"}, "mode"),
    ({"prompt": "hi", "extra": 1}, "extra"), ({"prompt": "hi", "items": [{}]}, "items[0].image"),
    ({"prompt": "hi", "items": [{"image": "a"}] * 3}, "items"), ({"prompt": "hi", "items": [{"image": 3}]}, "items[0].image"),
])
def test_invalid_specs_name_the_field(spec, field):
    with pytest.raises(SpecError) as err:
        validate(spec, SCHEMA)
    assert err.value.field == field and err.value.http_status == 422


def make_ctx(tmp_path, events=None):
    out, inp = tmp_path / "out", tmp_path / "in"
    out.mkdir()
    inp.mkdir()
    job = Job(id="j", op="generate", spec={}, output_dir=out, input_dir=inp)
    return JobContext(job, (events if events is not None else []).append)


def test_context_outputs_stay_inside_output_dir(tmp_path):
    ctx = make_ctx(tmp_path)
    ctx.path("a/b.png").write_bytes(b"1234")
    entry = ctx.add_output("a/b.png", "image", width=2)
    assert entry == {"name": "a/b.png", "kind": "image", "bytes": 4, "mime": "image/png", "width": 2}
    with pytest.raises(ValueError):
        ctx.path("../escape.png")
    with pytest.raises(FileNotFoundError):
        ctx.add_output("missing.png")


def test_context_blob_references(tmp_path):
    ctx = make_ctx(tmp_path)
    raw = b"\x89PNG data"
    b64 = base64.b64encode(raw).decode()
    assert ctx.read_blob(b64) == ctx.read_blob("data:image/png;base64," + b64) == ctx.read_blob({"base64": b64}) == raw
    (tmp_path / "in" / "x.bin").write_bytes(raw)
    assert ctx.read_blob({"path": "x.bin"}) == ctx.read_blob({"path": str(tmp_path / "in" / "x.bin")}) == raw
    (tmp_path / "secret").write_bytes(b"no")
    for bad in ({"path": "../secret"}, {"path": str(tmp_path / "secret")}, {"path": "/etc/passwd"}, "not base64!!", "", 7):
        with pytest.raises(SpecError):
            ctx.read_blob(bad)
    with pytest.raises(SpecError) as err:
        ctx.read_blob(b64, max_bytes=3)
    assert err.value.http_status == 413
    with pytest.raises(SpecError) as err:
        ctx.read_blob({"path": "nope.bin"})
    assert err.value.http_status == 404


def test_context_events_cancel_and_timings(tmp_path):
    events = []
    ctx = make_ctx(tmp_path, events)
    ctx.stage("one")
    ctx.progress(1.7, "over")
    ctx.stage("two", 0.5)
    with ctx.timer("inner"):
        pass
    ctx.preview("frame", data=b"abc", index=3)
    assert events[1] == {"type": "progress", "progress": 1.0, "message": "over"}
    assert events[-1] == {"type": "preview", "kind": "frame", "index": 3, "data": "YWJj", "bytes": 3}
    assert [s["name"] for s in ctx.timings()] == ["one", "inner", "two"]
    fired = []
    ctx.on_cancel(lambda: fired.append(1))
    ctx.check_cancelled()
    ctx.request_cancel()
    ctx.request_cancel()
    assert fired == [1] and ctx.cancelled
    with pytest.raises(Cancelled):
        ctx.check_cancelled()
    with pytest.raises(Cancelled):
        ctx.sleep(5)


def test_sysutil_pinned_memory_rule_and_shm_cleanup():
    mm = sysutil.anonymous_dontfork_map(1 << 20)
    assert len(mm) == 1 << 20
    mm[:4] = b"abcd"
    # MADV_DONTFORK really is set: the mapping shows "dd" (do not copy on fork) in smaps VmFlags
    flags = [line for line in Path("/proc/self/smaps").read_text().split("VmFlags:")[1:]]
    assert any(" dd" in f.splitlines()[0] for f in flags)
    mm.close()
    name = f"moonpie-test-{id(mm)}-x.bin"
    (sysutil.SHM_DIR / name).write_bytes(b"x")
    assert sysutil.cleanup_shm(f"moonpie-test-{id(mm)}-") == [name]
    assert not (sysutil.SHM_DIR / name).exists()
    with pytest.raises(ValueError):
        sysutil.cleanup_shm("")
    with pytest.raises(ValueError):
        sysutil.cleanup_shm("../x")
    assert sysutil.mem_available_mb() > 0 and sysutil.rss_mb() > 0
    assert sysutil.gpu_snapshot()["total_mb"] is None  # no torch imported: never creates a CUDA context
    assert mmap.MADV_DONTFORK
