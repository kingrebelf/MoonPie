"""GPU-free tests of the avatar-video planning and quality rules (no torch, no ffmpeg, no video)."""
from __future__ import annotations

import pytest

from av_lib import plan as P
from av_lib import quality as Q


def seg(clip, start, end, **kw):
    s = P.Segment(clip, start, end, **kw)
    s.kind = P.classify(s)
    return s


SEGMENTS = [
    seg("a", 0, 75, energy=0.1, head=0.1, frontal=1.0, talk=0.6),
    seg("a", 75, 150, energy=0.9, head=0.5, frontal=0.9, talk=0.7),
    seg("b", 0, 75, energy=0.5, head=0.3, frontal=0.95, talk=0.5),
    seg("b", 75, 150, energy=0.2, head=0.9, frontal=0.3, talk=0.1),
]


@pytest.mark.parametrize("total", [1, 30, 75, 76, 400, 2501])
def test_timeline_has_exact_length(total):
    pieces = P.driving_timeline(SEGMENTS, total, seed=3)
    assert P.timeline_frames(pieces) == total
    for p in pieces:
        assert 0 < p.frames <= 75
        assert p.fade_in <= p.frames // 4 or p.fade_in == 0


def test_timeline_is_seeded():
    a = P.driving_timeline(SEGMENTS, 900, seed=7)
    b = P.driving_timeline(SEGMENTS, 900, seed=7)
    c = P.driving_timeline(SEGMENTS, 900, seed=8)
    assert a == b
    assert a != c


def test_gesture_intensity_picks_moving_segments():
    calm = P.driving_timeline(SEGMENTS, 2000, gesture=0.0, head_motion=0.0, seed=1, top_k=1)
    busy = P.driving_timeline(SEGMENTS, 2000, gesture=1.0, head_motion=0.5, seed=1, top_k=1)
    assert {(p.clip, p.start if not p.reverse else p.end - 75) for p in calm} == {("a", 0)}
    assert {p.clip for p in busy} == {"a"} and all(p.start >= 75 for p in busy)


def test_ping_pong_turns_do_not_fade():
    pieces = P.driving_timeline([SEGMENTS[0]], 300, seed=0, max_repeat=2)
    # forward, backward (no fade at the turn), then the same segment again (a new hand-over: faded)
    assert pieces[0].reverse is False and pieces[1].reverse is True
    assert pieces[1].fade_in == 0
    assert pieces[1].end == pieces[0].end


def test_timeline_needs_footage():
    with pytest.raises(ValueError):
        P.driving_timeline([seg("x", 0, 10)], 50)


def test_windows_of_clip_drops_faceless_windows():
    n = 300
    per = {"body": [1.0] * n, "head": [0.1] * n, "frontal": [1.0] * n, "mouth": [0.05, 0.1] * (n // 2),
           "face": [1.0] * 150 + [0.0] * 150}
    segs = P.windows_of_clip("c", per)
    assert segs and all(s.end <= 150 for s in segs)
    assert sum(s.frames for s in segs) == 150


def test_idle_segment_is_calm_and_frontal():
    assert P.idle_segment(SEGMENTS) is SEGMENTS[0]
    assert P.idle_segment([]) is None


def test_audio_chunks_cut_at_pauses():
    silences = [(28.0, 29.0), (61.0, 61.6), (90.0, 90.5)]
    chunks = P.audio_chunks(100.0, silences, target=30, longest=45)
    assert chunks[0].start == 0 and chunks[-1].end == 100.0
    assert [round(c.end, 1) for c in chunks[:-1]] == [28.5, 61.3]
    assert all(c.end - c.start <= 45 for c in chunks)


def test_audio_chunks_short_and_no_pauses():
    assert P.audio_chunks(20.0) == [P.Chunk(0.0, 20.0)]
    chunks = P.audio_chunks(130.0, [], target=30, longest=45)
    assert all(c.end - c.start <= 45 for c in chunks)
    assert chunks[-1].end == 130.0
    assert all(c.end - c.start >= 8 for c in chunks)


def test_talk_windows():
    assert P.talk_windows(50).windows == 1
    assert P.talk_windows(81).windows == 1
    assert P.talk_windows(82).windows == 2
    assert P.talk_windows(81 + 72 * 3).windows == 4
    with pytest.raises(ValueError):
        P.talk_windows(100, frames=80)


def good_stats(**kw):
    base = dict(width=1920, height=1080, fps=25, seconds=60, frames=1500, face_share=1.0, face_height=0.3, face_pixels=330,
                face_luma=140, face_contrast=45, side_ratio=1.1, blur=20, yaw_range=40, frontal_share=0.9,
                mouth_activity=0.04, body_motion=4.0, audio_db=-22.0)
    base.update(kw)
    return Q.ClipStats(**base)


def test_good_clip_is_good():
    checks = Q.assess(good_stats(), step="talk")
    assert Q.verdict(checks) == "good", [c for c in checks if c.status != "good"]


@pytest.mark.parametrize("change,check_id", [
    ({"face_luma": 50}, "lighting"),
    ({"face_luma": 230}, "lighting"),
    ({"blur": 5}, "sharpness"),
    ({"face_height": 0.05, "face_pixels": 60}, "face_size"),
    ({"width": 640, "height": 360}, "resolution"),
    ({"face_share": 0.5}, "face_found"),
    ({"audio_db": None}, "audio"),
])
def test_bad_things_are_flagged(change, check_id):
    checks = {c.id: c for c in Q.assess(good_stats(**change), step="talk")}
    assert checks[check_id].status == "bad"
    assert checks[check_id].tip


def test_step_specific_checks():
    gestures = {c.id: c for c in Q.assess(good_stats(body_motion=0.5), step="gestures")}
    assert gestures["gestures"].status == "bad"
    turns = {c.id: c for c in Q.assess(good_stats(yaw_range=5), step="turns")}
    assert turns["head_turns"].status == "bad"
    idle = {c.id: c for c in Q.assess(good_stats(body_motion=6), step="idle")}
    assert idle["calm"].status == "bad"


def test_still_skips_motion_checks():
    ids = {c.id for c in Q.assess(good_stats(still=True, fps=0))}
    assert "fps" not in ids and "audio" not in ids and "head_turns" not in ids


def test_profile_readiness():
    r = Q.profile_readiness([{"seconds": 130, "verdict": "good", "step": "talk"}, {"seconds": 40, "verdict": "bad", "step": "gestures"},
                             {"seconds": 0, "verdict": "good", "still": True}])
    assert r["usable_seconds"] == 130 and r["instant_ready"] and r["train_ready"] and not r["train_recommended"]
    assert "gestures" in r["missing_steps"] and "talk" not in r["missing_steps"]


def test_landmark_metrics_yaw_sign():
    pts = [(0.5, 0.5)] * 468
    pts = list(pts)
    pts[Q.CHEEK_R] = (0.4, 0.5)
    pts[Q.CHEEK_L] = (0.6, 0.5)
    pts[Q.FOREHEAD] = (0.5, 0.3)
    pts[Q.CHIN] = (0.5, 0.7)
    pts[Q.NOSE] = (0.55, 0.5)
    m = Q.landmarks_metrics(pts, 1000, 1000)
    assert 25 < m["yaw"] < 35
    pts[Q.NOSE] = (0.5, 0.5)
    assert abs(Q.landmarks_metrics(pts, 1000, 1000)["yaw"]) < 1e-6


def test_lora_merge_pairs_and_deltas():
    torch = pytest.importorskip("torch")
    from av_lib.talk import merge_lora
    state = {"blocks.0.attn.q.weight": torch.zeros(4, 3), "blocks.0.attn.q.bias": torch.zeros(4), "blocks.0.norm.weight": torch.ones(4)}
    lora = {
        "diffusion_model.blocks.0.attn.q.lora_down.weight": torch.ones(2, 3),
        "diffusion_model.blocks.0.attn.q.lora_up.weight": torch.ones(4, 2),
        "diffusion_model.blocks.0.attn.q.alpha": torch.tensor(2.0),
        "diffusion_model.blocks.0.attn.q.diff_b": torch.full((4,), 0.5),
        "diffusion_model.blocks.0.norm.diff": torch.full((4,), 0.25),
        "diffusion_model.blocks.9.missing.diff": torch.ones(1),
    }
    assert merge_lora(state, lora, 1.0) == 3
    assert torch.allclose(state["blocks.0.attn.q.weight"], torch.full((4, 3), 2.0))  # up @ down = 2, alpha / rank = 1
    assert torch.allclose(state["blocks.0.attn.q.bias"], torch.full((4,), 0.5))
    assert torch.allclose(state["blocks.0.norm.weight"], torch.full((4,), 1.25))


def test_retime_keeps_starts_and_pauses_when_there_is_room():
    placed, total = P.retime([(0.5, 2.0), (3.0, 5.0)], [1.2, 1.5])
    assert [p.start for p in placed] == [0.5, 3.0]
    assert all(p.speed == 1.0 for p in placed)
    assert total == 5.0


def test_retime_speeds_up_a_little_then_pushes_later():
    # line 1 is 3 s for a 2.38 s room: sped up to the cap (1.15), the rest pushes line 2
    placed, total = P.retime([(0.0, 2.0), (2.5, 4.0)], [3.0, 1.0], max_speed=1.15, min_gap=0.12)
    assert placed[0].speed == 1.15
    assert placed[1].start > 2.5
    assert placed[1].start >= placed[0].start + placed[0].length + 0.12 - 1e-6
    assert total >= placed[1].start + placed[1].length - 1e-6
    # a mild overrun is absorbed by speed alone
    placed, _ = P.retime([(0.0, 2.0), (2.5, 4.0)], [2.6, 1.0])
    assert 1.0 < placed[0].speed <= 1.15 and placed[1].start == 2.5


def test_retime_needs_one_duration_per_slot():
    with pytest.raises(ValueError):
        P.retime([(0, 1)], [])
