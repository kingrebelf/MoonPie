"""Pure planning (no torch, no ffmpeg): footage segments, the driving timeline of a render, long-audio chunks.

Footage of a person is cut into segments of a few seconds, each scored for how much the body moves (`energy`), how much
the head moves (`head`), how often the face looks at the camera (`frontal`) and how much the mouth moves (`talk`).
A render picks segments whose scores match the asked gesture intensity, head motion and eye contact, and plays them
one after another (forward, then backward when a segment must run longer) with short cross-fades, so the generated
mouth sits on the person's own natural movement and a long video never shows a jump cut.
"""
from __future__ import annotations

import math
import random
from dataclasses import asdict, dataclass, field
from typing import Iterable, Sequence

FPS = 25
#: Length of an analysis window (frames). Three seconds: long enough for a gesture, short enough to choose from.
WINDOW = 75
#: A window whose face was missing in more than this share of frames is not used to drive a render.
MAX_MISSING = 0.2


@dataclass
class Segment:
    clip: str
    start: int
    end: int  # exclusive
    energy: float = 0.0  # body and hand motion, 0..1
    head: float = 0.0  # head motion, 0..1
    frontal: float = 1.0  # share of frames looking at the camera, 0..1
    talk: float = 0.0  # mouth activity, 0..1
    sharp: float = 1.0  # relative sharpness, 0..1
    kind: str = "calm"  # calm | talk | gesture | turn

    @property
    def frames(self) -> int:
        return self.end - self.start

    def to_dict(self) -> dict:
        return asdict(self)

    @staticmethod
    def from_dict(data: dict) -> "Segment":
        known = {f for f in Segment.__dataclass_fields__}  # noqa: C416
        return Segment(**{k: v for k, v in data.items() if k in known})


@dataclass
class Piece:
    """One stretch of the driving video: frames [start, end) of `clip`, played backward when `reverse`."""
    clip: str
    start: int
    end: int
    reverse: bool = False
    fade_in: int = 0  # frames of cross-fade with the piece before

    @property
    def frames(self) -> int:
        return self.end - self.start


def _norm(values: Sequence[float], cap: float | None = None) -> list[float]:
    """Scale to 0..1 by a robust maximum (95th percentile) so one wild frame does not flatten everything else."""
    if not values:
        return []
    ordered = sorted(values)
    top = cap if cap is not None else ordered[min(len(ordered) - 1, int(0.95 * (len(ordered) - 1)))]
    if top <= 1e-9:
        return [0.0 for _ in values]
    return [max(0.0, min(1.0, v / top)) for v in values]


def classify(segment: Segment) -> str:
    if segment.head >= 0.6 and segment.frontal < 0.6:
        return "turn"
    if segment.energy >= 0.55:
        return "gesture"
    if segment.talk >= 0.35:
        return "talk"
    return "calm"


def windows_of_clip(clip: str, per_frame: dict[str, Sequence[float]], window: int = WINDOW,
                    energy_cap: float | None = None, head_cap: float | None = None) -> list[Segment]:
    """Cut one clip's per-frame measurements into segments.

    per_frame keys (equal length; one value per frame at 25 fps): `body` (body/hand motion), `head` (head motion),
    `frontal` (1 when the face looks at the camera), `mouth` (mouth opening), `sharp` (sharpness), `face` (1 when a
    face was found). Missing keys count as zeros (face: ones).
    """
    n = max((len(v) for v in per_frame.values()), default=0)
    if n == 0:
        return []
    get = lambda key, default: list(per_frame.get(key) or [default] * n)  # noqa: E731
    body, head, frontal, mouth, sharp, face = (get("body", 0.0), get("head", 0.0), get("frontal", 1.0),
                                               get("mouth", 0.0), get("sharp", 1.0), get("face", 1.0))
    count = max(1, round(n / window))
    size = n / count
    raw: list[tuple[int, int, float, float, float, float, float, float]] = []
    for i in range(count):
        a, b = int(round(i * size)), int(round((i + 1) * size))
        if b - a < 16:
            continue
        span = range(a, b)
        missing = 1.0 - sum(face[j] for j in span) / (b - a)
        if missing > MAX_MISSING:
            continue
        mouth_span = [mouth[j] for j in span]
        mean_mouth = sum(mouth_span) / len(mouth_span)
        mouth_var = math.sqrt(sum((m - mean_mouth) ** 2 for m in mouth_span) / len(mouth_span))
        raw.append((a, b, sum(body[j] for j in span) / (b - a), sum(head[j] for j in span) / (b - a),
                    sum(frontal[j] for j in span) / (b - a), mouth_var, sum(sharp[j] for j in span) / (b - a), missing))
    energies = _norm([r[2] for r in raw], energy_cap)
    heads = _norm([r[3] for r in raw], head_cap)
    talks = _norm([r[5] for r in raw])
    sharps = _norm([r[6] for r in raw])
    out = []
    for r, e, h, t, s in zip(raw, energies, heads, talks, sharps):
        seg = Segment(clip=clip, start=r[0], end=r[1], energy=round(e, 3), head=round(h, 3), frontal=round(r[4], 3),
                      talk=round(t, 3), sharp=round(s, 3))
        seg.kind = classify(seg)
        out.append(seg)
    return out


def score(segment: Segment, gesture: float, head_motion: float, eye_contact: float) -> float:
    """How well a segment fits the asked style: 0 (bad) .. about 3 (perfect)."""
    s = 1.0 - abs(segment.energy - gesture)
    s += 0.6 * (1.0 - abs(segment.head - head_motion))
    s += 0.8 * eye_contact * segment.frontal + 0.2 * (1.0 - eye_contact) * (1.0 - segment.frontal)
    s += 0.3 * segment.sharp
    return s


def driving_timeline(segments: Iterable[Segment], total: int, *, gesture: float = 0.4, head_motion: float = 0.4,
                     eye_contact: float = 1.0, seed: int = 0, crossfade: int = 6, top_k: int = 4,
                     max_repeat: int = 2) -> list[Piece]:
    """Pieces whose frames, minus the cross-fades, add up to exactly `total` frames.

    Picks among the `top_k` best-scoring segments (seeded, weighted by score), never the same segment twice in a row
    when there is a choice, and plays a segment forward then backward (ping-pong) up to `max_repeat` times before
    moving on, so the motion never jumps.
    """
    pool = [s for s in segments if s.frames >= 16]
    if not pool:
        raise ValueError("no usable footage segments")
    if total <= 0:
        return []
    rng = random.Random(seed)
    ranked = sorted(pool, key=lambda s: score(s, gesture, head_motion, eye_contact), reverse=True)
    best = ranked[: max(1, top_k)]
    weights = [max(0.05, score(s, gesture, head_motion, eye_contact)) ** 2 for s in best]
    pieces: list[Piece] = []
    made = 0
    last: Segment | None = None
    while made < total:
        choices = [s for s in best if s is not last] or best
        w = [weights[best.index(s)] for s in choices]
        seg = rng.choices(choices, weights=w, k=1)[0]
        reverse = False
        for turn in range(max(1, max_repeat)):
            # A cross-fade only where one segment hands over to another; a ping-pong turn meets frame to frame.
            fade = crossfade if (pieces and turn == 0) else 0
            fade = min(fade, seg.frames // 4, pieces[-1].frames // 4 if pieces else 0)
            need = total - made + fade
            length = min(seg.frames, need)
            if reverse:
                piece = Piece(seg.clip, seg.end - length, seg.end, True, fade)
            else:
                piece = Piece(seg.clip, seg.start, seg.start + length, False, fade)
            pieces.append(piece)
            made += length - fade
            reverse = not reverse
            if made >= total:
                break
        last = seg
    return pieces


def timeline_frames(pieces: Sequence[Piece]) -> int:
    return sum(p.frames - p.fade_in for p in pieces)


def idle_segment(segments: Iterable[Segment]) -> Segment | None:
    """The calmest, most frontal, sharpest segment: the profile's idle loop and poster."""
    pool = list(segments)
    if not pool:
        return None
    return max(pool, key=lambda s: (1 - s.energy) + 0.5 * (1 - s.head) + s.frontal + 0.5 * s.sharp + 0.3 * (1 - s.talk))


@dataclass
class Chunk:
    start: float  # seconds
    end: float


def audio_chunks(duration: float, silences: Sequence[tuple[float, float]] = (), target: float = 30.0,
                 longest: float = 45.0, shortest: float = 8.0) -> list[Chunk]:
    """Cut a long audio into chunks of about `target` seconds, each cut in the middle of a pause when one is near.

    `silences` are (start, end) pauses in seconds. A chunk is never longer than `longest`; the last chunk is merged
    into the one before when it would be shorter than `shortest`.
    """
    if duration <= longest:
        return [Chunk(0.0, duration)]
    mids = sorted((a + b) / 2 for a, b in silences if b > a)
    cuts: list[float] = []
    pos = 0.0
    while duration - pos > longest:
        lo, hi = pos + target * 0.6, min(pos + longest, duration - shortest)
        near = [m for m in mids if lo <= m <= hi]
        if near:
            cut = min(near, key=lambda m: abs(m - (pos + target)))
        else:
            cut = min(pos + target, hi)
        cuts.append(round(cut, 3))
        pos = cut
    bounds = [0.0, *cuts, duration]
    chunks = [Chunk(a, b) for a, b in zip(bounds, bounds[1:])]
    if len(chunks) > 1 and chunks[-1].end - chunks[-1].start < shortest:
        tail = chunks.pop()
        chunks[-1] = Chunk(chunks[-1].start, tail.end)
    return chunks


@dataclass
class TalkPlan:
    """InfiniteTalk's streaming: windows of `frames` frames, each starting from the last `motion` frames before."""
    frames: int = 81
    motion: int = 9
    windows: int = 1
    total: int = 0
    notes: list[str] = field(default_factory=list)


def talk_windows(total_frames: int, frames: int = 81, motion: int = 9) -> TalkPlan:
    """How many generation windows a clip of `total_frames` needs (InfiniteTalk streaming mode)."""
    if frames < 17 or (frames - 1) % 4:
        raise ValueError("frames must be 4n+1 and at least 17")
    if not 1 <= motion < frames:
        raise ValueError("motion frames out of range")
    if total_frames <= frames:
        return TalkPlan(frames, motion, 1, total_frames)
    step = frames - motion
    windows = 1 + math.ceil((total_frames - frames) / step)
    return TalkPlan(frames, motion, windows, total_frames)


@dataclass
class Placed:
    start: float  # seconds in the new audio
    speed: float  # tempo factor (1 = as spoken; above 1 = a little faster)
    length: float  # seconds after the tempo change


def retime(slots: Sequence[tuple[float, float]], durations: Sequence[float], *, max_speed: float = 1.15,
           min_gap: float = 0.12) -> tuple[list[Placed], float]:
    """Lay translated lines back on the original timeline (video translate).

    slots: the original lines' (start, end) in seconds; durations: how long each translated line is as spoken. Each
    line starts where its original did, or right after the line before it (plus `min_gap`) when that one ran over.
    A line longer than the room it has (until the next original line starts) is sped up, at most `max_speed`; what
    is still too long pushes the next lines later. Pauses between lines are kept as in the original when there is
    room, so the face keeps its rhythm. Returns the placements and the total length.
    """
    if len(slots) != len(durations):
        raise ValueError("one duration per slot")
    out: list[Placed] = []
    cursor = 0.0
    for i, ((start, end), dur) in enumerate(zip(slots, durations)):
        begin = max(start, cursor + (min_gap if out else 0.0))
        nxt = slots[i + 1][0] if i + 1 < len(slots) else None
        room = (nxt - begin - min_gap) if nxt is not None else max(end - begin, dur)
        speed = 1.0
        if room > 0 and dur > room:
            speed = min(max_speed, dur / room)
        length = dur / speed
        out.append(Placed(round(begin, 3), round(speed, 3), round(length, 3)))
        cursor = begin + length
    total = cursor
    if slots:
        total = max(total, slots[-1][1])
    return out, round(total, 3)
