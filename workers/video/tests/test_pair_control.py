"""Pair mode's rendezvous and control channel (SEC-15), without a GPU or the model.

The control messages between rank 0 and rank 1 are JSON, never pickle; the rendezvous is a FileStore in a private
directory; gloo binds to loopback. The two-process test runs only where torch is installed (the video environment):
  $MOONPIE_RUNTIME/envs/video/bin/python -m pytest workers/video/tests/test_pair_control.py
The NCCL half (and `ss` during a real pair load) needs two GPUs: confirm it with a pair-mode load on the server.

Run: workers/.venv/bin/python -m pytest workers/video/tests
"""
from __future__ import annotations

import json
import os
import pickle
import stat
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import video_engine as engine  # noqa: E402


def test_control_messages_round_trip_as_json():
    job = {"id": "j1", "prompt": "a cat", "width": 832, "height": 480, "num_frames": 81, "steps": 4,
           "guidance": 1.0, "seed": 7, "keyframes": {0: "/x/0.png"}, "references": [{"path": "/x/r.png", "role": "ref"}]}
    back = engine.decode_control(engine.encode_control(job))
    assert back["keyframes"] == {"0": "/x/0.png"}  # build_inputs reads int(k)
    assert {k: v for k, v in back.items() if k != "keyframes"} == {k: v for k, v in job.items() if k != "keyframes"}
    for message in (None, True, False, "staged", [[1, 4096], "float16"]):
        assert engine.decode_control(engine.encode_control(message)) == message


def test_a_pickle_is_refused():
    with pytest.raises(ValueError):
        engine.decode_control(pickle.dumps({"id": "j1"}))
    with pytest.raises(ValueError):
        engine.decode_control(pickle.dumps("staged", protocol=0))


def test_only_json_values_are_sent():
    for bad in ({1, 2}, b"bytes", object(), float("nan")):
        with pytest.raises((TypeError, ValueError)):
            engine.encode_control(bad)
    with pytest.raises(ValueError):
        engine.encode_control("x" * (engine.MAX_CONTROL_BYTES + 1))
    with pytest.raises(ValueError):
        engine.decode_control(b"x" * (engine.MAX_CONTROL_BYTES + 1))


def test_rendezvous_is_a_private_directory_and_is_removed():
    path = engine.new_rendezvous()
    folder = Path(path).parent
    try:
        assert folder.is_dir() and not Path(path).exists()
        assert stat.S_IMODE(folder.stat().st_mode) == 0o700
        Path(path).write_text("")
    finally:
        engine.remove_rendezvous(path)
    assert not folder.exists()


def test_remove_rendezvous_touches_nothing_else(tmp_path):
    other = tmp_path / "keep"
    other.mkdir()
    (other / "store").write_text("x")
    engine.remove_rendezvous(str(other / "store"))
    assert (other / "store").exists()
    engine.remove_rendezvous("")


def test_loopback_env():
    env = engine.loopback_env({"PATH": "/bin", "GLOO_SOCKET_IFNAME": "eth0"})
    assert env == {"PATH": "/bin", "GLOO_SOCKET_IFNAME": "lo", "NCCL_SOCKET_IFNAME": "lo"}


def test_manifest_keeps_sockets_on_loopback():
    spawn_env = json.loads((HERE / "manifest.json").read_text(encoding="utf-8"))["spawn"]["env"]
    assert spawn_env["GLOO_SOCKET_IFNAME"] == "lo" and spawn_env["NCCL_SOCKET_IFNAME"] == "lo"


# ---------------------------------------------------------------------------------------- two real ranks (gloo, CPU)
def _listening_addresses(pid: int) -> list[str]:
    """Local addresses of the TCP sockets in LISTEN state that `pid` holds (from /proc, no tools needed)."""
    inodes = set()
    for fd in os.listdir(f"/proc/{pid}/fd"):
        try:
            target = os.readlink(f"/proc/{pid}/fd/{fd}")
        except OSError:
            continue
        if target.startswith("socket:["):
            inodes.add(target[8:-1])
    found = []
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            lines = Path(table).read_text().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            cols = line.split()
            if cols[3] == "0A" and cols[9] in inodes:  # 0A = LISTEN
                found.append(cols[1])
    return found


def _is_loopback(hex_address: str) -> bool:
    host = hex_address.split(":")[0]
    if len(host) == 8:  # IPv4, little-endian
        return host.endswith("7F")
    return host in ("00000000000000000000000001000000",) or host.startswith("0000000000000000FFFF0000") and host.endswith("7F")


def _rank(rank: int, rdv: str, out: str) -> None:
    import torch.distributed as dist
    os.environ.update(engine.loopback_env({}))
    engine.configure(rank, ["0", "1"], rdv, "test")
    dist.init_process_group("gloo", rank=rank, world_size=2, init_method=f"file://{rdv}")
    engine.DIST["gloo"] = dist.group.WORLD
    got = engine._bcast_obj({"id": "j1", "steps": 4, "keyframes": {"0": "a.png"}} if rank == 0 else None)
    flag = engine._bcast_obj(True if rank == 0 else None)
    listening = _listening_addresses(os.getpid())
    Path(out).write_text(json.dumps({"got": got, "flag": flag, "listening": listening}))
    dist.barrier()
    dist.destroy_process_group()


def test_two_ranks_meet_through_the_file_and_exchange_json(tmp_path):
    pytest.importorskip("torch")
    import multiprocessing as mp
    rdv = engine.new_rendezvous()
    try:
        ctx = mp.get_context("spawn")
        procs = [ctx.Process(target=_rank, args=(rank, rdv, str(tmp_path / f"r{rank}.json"))) for rank in (0, 1)]
        for proc in procs:
            proc.start()
        for proc in procs:
            proc.join(120)
            assert proc.exitcode == 0
    finally:
        engine.remove_rendezvous(rdv)
    for rank in (0, 1):
        result = json.loads((tmp_path / f"r{rank}.json").read_text())
        assert result["got"] == {"id": "j1", "steps": 4, "keyframes": {"0": "a.png"}}
        assert result["flag"] is True
        assert all(_is_loopback(address) for address in result["listening"]), result["listening"]
