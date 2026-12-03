"""More than two GPUs for video, without a GPU or the model.

What is pinned down here:
  - which GPUs a worker uses out of CUDA_VISIBLE_DEVICES (1, 2 or 4; three run as a pair);
  - the page-lock order of N ranks (strictly one after the other) and that a pair exchanges exactly the one "pinned"
    message from rank 0 it always did;
  - the token arithmetic that decides between equal shards and diffusers' "anything" shards, and that two ranks
    never leave the equal-shard path (the pair stays bit-identical);
  - the context-parallel settings per mode.
The NCCL half needs GPUs: see the validation steps in docs/RECAST.md ("Checks on the GPUs").

Run: workers/.venv/bin/python -m pytest workers/video/tests
"""
from __future__ import annotations

import sys
import threading
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import video_engine as engine  # noqa: E402
import video_spec as vspec  # noqa: E402


class Bus:
    """A stand-in for the gloo group: a collective completes only when every rank has joined it with the same src."""

    def __init__(self, world: int):
        self.world = world
        self.barrier = threading.Barrier(world, timeout=10)
        self.lock = threading.Lock()
        self.calls: dict[int, list[int]] = {rank: [] for rank in range(world)}
        self.events: list[tuple[str, int]] = []

    def bcast(self, rank: int):
        def call(obj=None, src: int = 0):
            with self.lock:
                self.calls[rank].append(src)
            self.barrier.wait()
            return "pinned"
        return call

    def note(self, what: str, rank: int) -> None:
        with self.lock:
            self.events.append((what, rank))


def run_pin_protocol(world: int) -> Bus:
    bus = Bus(world)

    def rank_body(rank: int) -> None:
        bcast = bus.bcast(rank)
        if rank != 0:
            engine.pin_gate(rank, bcast)
        bus.note("pin-start", rank)
        bus.note("pin-end", rank)
        engine.pin_done(rank, world, bcast)

    threads = [threading.Thread(target=rank_body, args=(rank,)) for rank in range(world)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(15)
        assert not thread.is_alive(), "a rank is stuck in a collective"
    return bus


@pytest.mark.parametrize("world", [2, 3, 4])
def test_ranks_page_lock_one_after_the_other(world):
    bus = run_pin_protocol(world)
    # Every rank joined the same collectives in the same order: src 0, 1, ... world-2.
    for rank in range(world):
        assert bus.calls[rank] == list(range(world - 1)), f"rank {rank}"
    # No two locks overlap, and they happen in rank order.
    assert bus.events == [(what, rank) for rank in range(world) for what in ("pin-start", "pin-end")]


def test_a_pair_exchanges_exactly_the_old_pinned_message():
    bus = run_pin_protocol(2)
    assert bus.calls == {0: [0], 1: [0]}  # one message, sent by rank 0: the protocol of the pair is unchanged


def job(width, height, frames, refs=0):
    return {"width": width, "height": height, "num_frames": frames, "references": [{}] * refs}


def test_token_count():
    assert engine.token_count(job(832, 480, 81)) == 21 * 30 * 52
    assert engine.token_count(job(832, 480, 81, refs=2)) == 23 * 30 * 52
    assert engine.token_count(job(720, 544, 17)) == 5 * 34 * 45


def all_shapes():
    for sizes in vspec.SIZES.values():
        for width, height in sizes.values():
            for frames in range(17, 82, 4):
                for refs in range(0, 5):
                    yield job(width, height, frames, refs)


def test_two_ranks_always_split_evenly():
    """The pair never needs the uneven path, so nothing about its computation changes."""
    assert not any(engine.cp_uneven(j, 2) for j in all_shapes())


def test_four_ranks_know_which_jobs_split_unevenly():
    uneven = [j for j in all_shapes() if engine.cp_uneven(j, 4)]
    assert uneven, "544x720 with an odd number of latent frames does not divide by four"
    assert {(j["width"], j["height"]) for j in uneven} == {(720, 544), (544, 720)}
    assert not engine.cp_uneven(job(832, 480, 81), 4)
    assert engine.cp_uneven(job(720, 544, 81), 4) and not engine.cp_uneven(job(720, 544, 81, refs=1), 4)


class FakeConfig:
    def __init__(self, ring=1, ulysses=1):
        self.ring_degree, self.ulysses_degree = ring, ulysses
        self.ulysses_anything = self.ring_anything = False


def test_the_uneven_path_is_switched_per_job(monkeypatch):
    monkeypatch.delenv("VIDEO_CP_UNEVEN", raising=False)
    cfgs = [FakeConfig(ulysses=4), FakeConfig(ulysses=4)]
    assert engine.apply_cp_job(job(720, 544, 81), 4, cfgs) is True
    assert all(c.ulysses_anything and not c.ring_anything for c in cfgs)
    assert engine.apply_cp_job(job(832, 480, 81), 4, cfgs) is False
    assert not any(c.ulysses_anything or c.ring_anything for c in cfgs)
    pair = [FakeConfig(ulysses=2)]
    for j in all_shapes():
        assert engine.apply_cp_job(j, 2, pair) is False
    assert pair[0].ulysses_anything is False
    monkeypatch.setenv("VIDEO_CP_UNEVEN", "always")
    assert engine.apply_cp_job(job(832, 480, 81), 2, pair) is False  # never for a pair
    assert engine.apply_cp_job(job(832, 480, 81), 4, cfgs) is True
    monkeypatch.setenv("VIDEO_CP_UNEVEN", "refuse")
    with pytest.raises(engine.ModelFailure):
        engine.apply_cp_job(job(720, 544, 81), 4, cfgs)
    ring = [FakeConfig(ring=4)]
    monkeypatch.setenv("VIDEO_CP_UNEVEN", "auto")
    engine.apply_cp_job(job(720, 544, 81), 4, ring)
    assert ring[0].ring_anything and not ring[0].ulysses_anything


def test_context_parallel_settings():
    assert engine.cp_settings(2, "ulysses") == {"ulysses_degree": 2}
    assert engine.cp_settings(4, "") == {"ulysses_degree": 4}
    assert engine.cp_settings(4, "ring") == {"ring_degree": 4}
    assert engine.cp_settings(4, "hybrid") == {"ring_degree": 2, "ulysses_degree": 2}
    for world, mode in ((1, "ulysses"), (2, "hybrid"), (4, "mesh")):
        with pytest.raises(ValueError):
            engine.cp_settings(world, mode)


def test_which_gpus_a_worker_uses():
    try:
        import worker
    except Exception as exc:  # noqa: BLE001 - needs starlette/uvicorn (the worker runtime)
        pytest.skip(f"worker.py not importable here: {exc}")
    assert worker.ranks_for([]) == ["0"]
    assert worker.ranks_for(["2"]) == ["2"]
    assert worker.ranks_for(["2", "1"]) == ["2", "1"]
    assert worker.ranks_for(["2", "3", "1"]) == ["2", "3"]          # three run as a pair
    assert worker.ranks_for(["2", "3", "1", "0"]) == ["2", "3", "1", "0"]
    assert worker.ranks_for(["2", "3", "1", "0", "4"]) == ["2", "3", "1", "0"]
    assert worker.ranks_for(["2", "3", "1", "0"], limit=2) == ["2", "3"]
    assert [worker.mode_name(n) for n in (1, 2, 4)] == ["solo", "pair", "4 GPUs"]
    with pytest.raises(SystemExit):
        worker.rank_cli(["--rank", "4", "--rank-rdv", "/x", "--rank-gpus", "2,3,1,0", "--rank-tag", "t"])
    with pytest.raises(SystemExit):
        worker.rank_cli(["--rank", "2", "--rank-rdv", "/x", "--rank-gpus", "2,1", "--rank-tag", "t"])
