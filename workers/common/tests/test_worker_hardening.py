"""SEC-33: no full unpickling of cached files, confined input_dir / help_dir, safe /dev/shm staging."""
from __future__ import annotations

import os
import pickle
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from moonpie_worker import sysutil  # noqa: E402
from moonpie_worker.context import confine_write  # noqa: E402
from moonpie_worker.errors import SpecError  # noqa: E402
from moonpie_worker.safeload import load_array_pickle, load_blend, save_blend, torch_load_weights  # noqa: E402


class Evil:
    def __reduce__(self):
        return (os.system, ("echo pwned > /dev/null",))


def test_a_crafted_pickle_is_refused(tmp_path):
    bad = tmp_path / "blend.pkl"
    bad.write_bytes(pickle.dumps({"coords": [], "masks": [Evil()], "boxes": []}))
    with pytest.raises(pickle.UnpicklingError):
        load_array_pickle(bad)
    with pytest.raises(pickle.UnpicklingError):
        load_blend(tmp_path)


def test_plain_containers_load(tmp_path):
    ok = tmp_path / "plain.pkl"
    ok.write_bytes(pickle.dumps({"coords": [[1, 2, 3, 4]], "masks": [], "boxes": [(0, 0, 1, 1)]}))
    assert load_array_pickle(ok)["coords"] == [[1, 2, 3, 4]]


def test_blend_round_trips_as_npz_and_old_pickles_still_load(tmp_path):
    np = pytest.importorskip("numpy")
    coords = [[1, 2, 3, 4], [5, 6, 7, 8]]
    masks = [np.ones((3, 2), dtype=np.uint8), np.zeros((4, 4), dtype=np.uint8)]
    boxes = [[0, 0, 9, 9], [1, 1, 8, 8]]
    new = tmp_path / "new"
    new.mkdir()
    save_blend(new, coords, masks, boxes)
    got = load_blend(new)
    assert got["coords"] == coords and got["boxes"] == boxes
    assert [m.tolist() for m in got["masks"]] == [m.tolist() for m in masks]
    old = tmp_path / "old"
    old.mkdir()
    (old / "blend.pkl").write_bytes(pickle.dumps({"coords": coords, "masks": masks, "boxes": boxes}))
    assert load_blend(old)["coords"] == coords


def test_torch_files_load_weights_only(tmp_path):
    torch = pytest.importorskip("torch")
    good = tmp_path / "voxels.pt"
    torch.save({"layout": {"base_color": slice(0, 3)}, "attrs": torch.zeros(2)}, good)
    assert torch_load_weights(good, allow=[slice])["layout"]["base_color"] == slice(0, 3)
    bad = tmp_path / "latents.pt"
    torch.save({"x": Evil()}, bad)
    with pytest.raises(pickle.UnpicklingError):
        torch_load_weights(bad)


def test_help_dir_is_confined_to_the_write_roots(tmp_path, monkeypatch):
    home = tmp_path / "home"
    (home / "outputs" / "job" / "parts").mkdir(parents=True)
    monkeypatch.setenv("MOONPIE_HOME", str(home))
    monkeypatch.delenv("MOONPIE_WORKER_WRITE_ROOTS", raising=False)
    assert confine_write(str(home / "outputs" / "job" / "parts"), "help_dir") == (home / "outputs" / "job" / "parts").resolve()
    for bad in ("/", str(home / "secrets"), str(home / "outputs" / ".." / "db"), "relative/path"):
        with pytest.raises(SpecError):
            confine_write(bad, "help_dir")


def test_input_dir_outside_the_roots_is_refused(start_worker, tmp_path):
    home = tmp_path / "home"
    (home / "outputs").mkdir(parents=True)
    w = start_worker(env={"MOONPIE_HOME": str(home)})
    out = home / "outputs"
    body = {"job_id": "j-in", "output_dir": str(out / "j-in"), "spec": {}}
    r = w.client.post("/run", json={**body, "input_dir": "/"})
    assert r.status_code == 422 and r.json()["error"]["field"] == "input_dir"
    r = w.client.post("/run", json={**body, "job_id": "j-db", "input_dir": str(home / "db")})
    assert r.status_code == 422
    events = w.run("j-ok", out, input_dir=str(out / "j-ok"))
    assert events[-1]["type"] in ("result", "done", "complete") or events[-1].get("ok") is not False


def test_shm_staging_never_follows_a_planted_link(tmp_path, monkeypatch):
    monkeypatch.setattr(sysutil, "SHM_DIR", tmp_path)
    src = tmp_path / "src.safetensors"
    src.write_bytes(b"weights")
    victim = tmp_path / "victim"
    victim.write_bytes(b"keep")
    name = "moonpie-video-123-x.safetensors"
    (tmp_path / f"{name}.part").symlink_to(victim)  # the old, predictable temporary name
    dst = sysutil.stage_file_to_shm(src, name)
    assert dst.read_bytes() == b"weights" and victim.read_bytes() == b"keep"
    assert (dst.stat().st_mode & 0o777) == 0o600
    # A link at the exact temporary name makes the copy fail instead of writing through it.
    monkeypatch.setattr(sysutil.secrets, "token_hex", lambda _n: "fixed")
    (tmp_path / f"{name}.fixed.part").symlink_to(victim)
    with pytest.raises(OSError):
        sysutil.stage_file_to_shm(src, name)
    assert victim.read_bytes() == b"keep"
