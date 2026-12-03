"""Footage quality: per-frame measurements of a clip (OpenCV + MediaPipe Face Mesh, CPU) and the verdicts a person
sees next to each upload ("move closer", "more light", ...).

`assess()` is pure: it turns the summary numbers into checks, so the thresholds are unit-tested without video.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Callable

# Face Mesh landmark indices.
NOSE, CHIN, FOREHEAD, CHEEK_R, CHEEK_L = 1, 152, 10, 234, 454
LIP_TOP, LIP_BOTTOM, MOUTH_R, MOUTH_L = 13, 14, 78, 308
EYE_R_TOP, EYE_R_BOTTOM, EYE_L_TOP, EYE_L_BOTTOM = 159, 145, 386, 374

#: Steps of the guided recording and what each must show (the web page and the server use the same ids).
STEPS = {
    "talk": {"label": "Talk to the camera", "seconds": 120, "wants": ["speech", "frontal"]},
    "gestures": {"label": "Talk with your hands", "seconds": 60, "wants": ["speech", "body"]},
    "turns": {"label": "Turn your head slowly", "seconds": 20, "wants": ["yaw"]},
    "expressions": {"label": "Smile, laugh, look serious", "seconds": 30, "wants": ["mouth"]},
    "idle": {"label": "Listen quietly", "seconds": 20, "wants": ["calm"]},
}


@dataclass
class Check:
    id: str
    label: str
    status: str  # good | ok | bad
    value: float | None = None
    unit: str = ""
    tip: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {k: v for k, v in self.__dict__.items()}


@dataclass
class ClipStats:
    """What `measure()` found in one clip or picture."""
    width: int = 0
    height: int = 0
    fps: float = 25.0
    seconds: float = 0.0
    frames: int = 0
    still: bool = False
    face_share: float = 0.0  # share of sampled frames with exactly one face found
    multi_face_share: float = 0.0
    face_height: float = 0.0  # median face height / frame height
    face_pixels: float = 0.0  # median face height in pixels
    face_luma: float = 0.0  # median mean brightness of the face 0..255
    face_contrast: float = 0.0  # median standard deviation of the face's brightness
    side_ratio: float = 1.0  # brighter / darker half of the face
    blur: float = 0.0  # median Laplacian variance of the face crop scaled to 256 px
    yaw_range: float = 0.0  # degrees, 5th..95th percentile
    frontal_share: float = 0.0
    mouth_activity: float = 0.0  # std of the mouth opening (share of face height)
    body_motion: float = 0.0  # hand movement: mean per frame, % of the face height (0 when no hand is in view)
    hands_share: float = 0.0  # share of frames with a hand in view
    audio_db: float | None = None  # mean volume of the audio track (dBFS); None: no audio track
    per_frame: dict[str, list[float]] = field(default_factory=dict)

    def summary(self) -> dict[str, Any]:
        return {k: (round(v, 4) if isinstance(v, float) else v) for k, v in self.__dict__.items() if k != "per_frame"}


def _status(value: float, good: float, ok: float, higher_is_better: bool = True) -> str:
    if higher_is_better:
        return "good" if value >= good else "ok" if value >= ok else "bad"
    return "good" if value <= good else "ok" if value <= ok else "bad"


def assess(stats: ClipStats, step: str | None = None, framing: str = "half_body") -> list[Check]:
    """Checks for one upload. `step` (a STEPS id) adds what that recording step is for."""
    out: list[Check] = []
    short = min(stats.width, stats.height)
    out.append(Check("resolution", "Resolution", _status(short, 1080, 720), short, "px",
                     "" if short >= 1080 else "Record in 1080p or 4K if your camera can: the face is regenerated at 512 px and fine detail comes from your footage."))
    if not stats.still:
        out.append(Check("fps", "Frame rate", _status(stats.fps, 24, 20), round(stats.fps, 1), "fps",
                         "" if stats.fps >= 24 else "Use 25 or 30 fps; low frame rates make the mouth jumpy."))
    out.append(Check("face_found", "One face in view", _status(stats.face_share, 0.95, 0.8), round(stats.face_share, 3), "",
                     "" if stats.face_share >= 0.95 else "Keep your whole face in the frame and facing the camera most of the time."))
    if stats.multi_face_share > 0.05:
        out.append(Check("one_person", "Only you", "bad" if stats.multi_face_share > 0.25 else "ok", round(stats.multi_face_share, 3), "",
                         "Another face is in the picture: record alone (posters and screens count)."))
    # Face size: big enough for detail, small enough to show the shoulders (and hands for half-body).
    want = (0.28, 0.18) if framing == "head" else (0.16, 0.1)
    size_status = _status(stats.face_height, *want)
    if framing != "head" and stats.face_height > 0.55:
        size_status = "ok"
    out.append(Check("face_size", "Face size", size_status, round(stats.face_height, 3), "of frame height",
                     "Move closer to the camera." if size_status == "bad" else
                     ("Step back a little so your shoulders and hands are in view." if stats.face_height > 0.55 and framing != "head" else "")))
    out.append(Check("face_pixels", "Face detail", _status(stats.face_pixels, 300, 200), round(stats.face_pixels), "px",
                     "" if stats.face_pixels >= 300 else "Your face is under 300 px tall: move closer or record at a higher resolution."))
    if stats.face_luma < 70:
        light = Check("lighting", "Lighting", "bad", round(stats.face_luma), "/255", "Too dark: face a window or a lamp.")
    elif stats.face_luma < 95:
        light = Check("lighting", "Lighting", "ok", round(stats.face_luma), "/255", "A little dark: more light on your face gives sharper results.")
    elif stats.face_luma > 215:
        light = Check("lighting", "Lighting", "bad", round(stats.face_luma), "/255", "Over-exposed: turn the light down or move away from it.")
    else:
        light = Check("lighting", "Lighting", "good", round(stats.face_luma), "/255")
    out.append(light)
    if stats.side_ratio > 1.6:
        out.append(Check("even_light", "Even light", "bad" if stats.side_ratio > 2.2 else "ok", round(stats.side_ratio, 2), "x",
                         "One side of your face is much darker: put the light in front of you."))
    out.append(Check("contrast", "Contrast", _status(stats.face_contrast, 35, 22), round(stats.face_contrast, 1), "",
                     "" if stats.face_contrast >= 35 else "The picture looks flat or hazy: clean the lens, avoid back-light."))
    out.append(Check("sharpness", "Sharpness (motion blur)", _status(stats.blur, 12, 7), round(stats.blur, 1), "",
                     "" if stats.blur >= 12 else "The face is blurry: hold the camera still, use more light (shorter exposure) and check the focus."))
    if not stats.still:
        if step in (None, "turns"):
            target = (35, 20) if step == "turns" else (10, 0)
            out.append(Check("head_turns", "Head turns", _status(stats.yaw_range, *target), round(stats.yaw_range), "°",
                             "Turn your head slowly left and right (about 30°) so the model learns your profile." if stats.yaw_range < target[0] else ""))
        if step in (None, "talk", "gestures", "expressions"):
            if stats.audio_db is None:
                out.append(Check("audio", "Sound", "bad" if step in ("talk", "gestures") else "ok", None, "",
                                 "This clip has no sound: the training pairs your mouth with your voice, so record with sound."))
            else:
                out.append(Check("audio", "Sound", _status(stats.audio_db, -30, -42), round(stats.audio_db, 1), "dB",
                                 "" if stats.audio_db >= -30 else "Your voice is quiet: move the microphone closer."))
            out.append(Check("talking", "Talking", _status(stats.mouth_activity, 0.02, 0.01), round(stats.mouth_activity, 4), "",
                             "" if stats.mouth_activity >= 0.02 else "Little mouth movement: talk naturally to the camera."))
        if step == "gestures":
            out.append(Check("gestures", "Gestures", _status(stats.body_motion, 5.0, 3.5), round(stats.body_motion, 2), "",
                             "" if stats.body_motion >= 5.0 else "Move your hands more, inside the frame, as you would when explaining something."))
        if step == "idle":
            out.append(Check("calm", "Calm", _status(stats.body_motion, 3.0, 5.0, higher_is_better=False), round(stats.body_motion, 2), "",
                             "" if stats.body_motion <= 3.0 else "Stay still and listen: this becomes the pause between sentences."))
        if step == "talk":
            out.append(Check("frontal", "Eye contact", _status(stats.frontal_share, 0.7, 0.5), round(stats.frontal_share, 3), "",
                             "" if stats.frontal_share >= 0.7 else "Look into the lens more of the time."))
    return out


def verdict(checks: list[Check]) -> str:
    if any(c.status == "bad" for c in checks):
        return "bad"
    if any(c.status == "ok" for c in checks):
        return "ok"
    return "good"


def profile_readiness(clips: list[dict[str, Any]]) -> dict[str, Any]:
    """Whether a profile has enough footage. clips: [{"seconds", "verdict", "step", "still"}]."""
    usable = [c for c in clips if c.get("verdict") in ("good", "ok") and not c.get("still")]
    total = sum(float(c.get("seconds") or 0) for c in usable)
    by_step: dict[str, float] = {}
    for c in usable:
        key = str(c.get("step") or "talk")
        by_step[key] = by_step.get(key, 0.0) + float(c.get("seconds") or 0)
    instant = total >= 10
    train = total >= 120
    best = total >= 300
    missing = [sid for sid, s in STEPS.items() if by_step.get(sid, 0.0) < s["seconds"] * 0.5]
    return {"usable_seconds": round(total, 1), "by_step": {k: round(v, 1) for k, v in by_step.items()},
            "instant_ready": instant, "train_ready": train, "train_recommended": best, "missing_steps": missing}


# ---------------------------------------------------------------------------------------------------------------- #
# Measuring (OpenCV + MediaPipe on the CPU; imported lazily so the pure part above needs neither).

def _percentile(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    pos = (len(ordered) - 1) * q
    lo, hi = math.floor(pos), math.ceil(pos)
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo)


def _median(values: list[float]) -> float:
    return _percentile(values, 0.5)


def landmarks_metrics(points: list[tuple[float, float]], width: int, height: int) -> dict[str, float]:
    """Yaw (degrees, signed), pitch proxy, mouth opening and the face box from Face Mesh points (normalised 0..1)."""
    px = lambda i: (points[i][0] * width, points[i][1] * height)  # noqa: E731
    nose, chin, top = px(NOSE), px(CHIN), px(FOREHEAD)
    right, left = px(CHEEK_R), px(CHEEK_L)
    face_h = max(1.0, math.dist(top, chin))
    half_w = max(1.0, math.dist(right, left) / 2)
    mid_x = (right[0] + left[0]) / 2
    yaw = math.degrees(math.asin(max(-1.0, min(1.0, (nose[0] - mid_x) / half_w))))
    mid_y = (top[1] + chin[1]) / 2
    pitch = (nose[1] - mid_y) / face_h
    mouth = math.dist(px(LIP_TOP), px(LIP_BOTTOM)) / face_h
    xs = [p[0] * width for p in points]
    ys = [p[1] * height for p in points]
    return {"yaw": yaw, "pitch": pitch, "mouth": mouth, "x0": min(xs), "y0": min(ys), "x1": max(xs), "y1": max(ys),
            "face_h": face_h, "nose_x": nose[0], "nose_y": nose[1]}


def measure(path: str, *, max_frames: int = 1500, stride: int | None = None, audio_db: float | None = None,
            still: bool = False, progress: Callable[[float], None] | None = None,
            cancelled: Callable[[], bool] | None = None) -> ClipStats:
    """Measure a picture or a clip. Every frame up to `max_frames` (25 fps clips: one minute), then every n-th."""
    import cv2
    import mediapipe as mp
    import numpy as np

    stats = ClipStats(still=still, audio_db=audio_db)
    if still:
        image = cv2.imread(path, cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError("the picture could not be read")
        frames_iter = iter([image])
        stats.height, stats.width = image.shape[:2]
        stats.frames = 1
        total = 1
    else:
        cap = cv2.VideoCapture(path)
        if not cap.isOpened():
            raise ValueError("the clip could not be read")
        stats.width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        stats.height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        stats.fps = float(cap.get(cv2.CAP_PROP_FPS) or 25.0)
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        stats.frames = total
        stats.seconds = total / stats.fps if stats.fps > 0 else 0.0

        def gen():
            while True:
                ok, frame = cap.read()
                if not ok:
                    break
                yield frame
            cap.release()
        frames_iter = gen()
    step = stride or max(1, math.ceil(max(total, 1) / max_frames))

    per: dict[str, list[float]] = {k: [] for k in ("face", "body", "head", "frontal", "mouth", "sharp", "yaw", "frame_motion")}
    faces = multi = 0
    heights, pixels, lumas, contrasts, ratios, blurs, mouths, motions = [], [], [], [], [], [], [], []
    prev_small = None
    prev_nose = None
    prev_yaw = None
    hands = mp.solutions.hands.Hands(static_image_mode=still, max_num_hands=2, model_complexity=0,
                                     min_detection_confidence=0.5, min_tracking_confidence=0.5)
    prev_hands: list | None = None
    hand_frames = 0
    face_scale = 0.0
    mesh = mp.solutions.face_mesh.FaceMesh(static_image_mode=still, max_num_faces=2, refine_landmarks=False,
                                           min_detection_confidence=0.5, min_tracking_confidence=0.5)
    try:
        index = 0
        last_frame = None
        for frame in frames_iter:
            if index % step:
                index += 1
                last_frame = frame
                continue
            if cancelled and cancelled():
                break
            h, w = frame.shape[:2]
            scale = 640.0 / max(h, w) if max(h, w) > 640 else 1.0
            small = cv2.resize(frame, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA) if scale < 1 else frame
            rgb_small = cv2.cvtColor(small, cv2.COLOR_BGR2RGB)
            result = mesh.process(rgb_small)
            # Hands: gestures are hand movement relative to the size of the face (background motion does not count).
            hand_result = hands.process(rgb_small)
            hand_points = []
            for hand in (hand_result.multi_hand_landmarks or [])[:2]:
                for i in (0, 4, 8, 12, 20):  # wrist and finger tips
                    hand_points.append((hand.landmark[i].x * w, hand.landmark[i].y * h))
            if hand_points:
                hand_frames += 1
            found = result.multi_face_landmarks or []
            gray_small = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            if len(found) > 1:
                multi += 1
            if found:
                faces += 1 if len(found) == 1 else 0
                pts = [(lm.x, lm.y) for lm in found[0].landmark]
                m = landmarks_metrics(pts, w, h)
                x0, y0 = max(0, int(m["x0"])), max(0, int(m["y0"]))
                x1, y1 = min(w, int(m["x1"])), min(h, int(m["y1"]))
                crop = frame[y0:y1, x0:x1]
                if crop.size:
                    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
                    lumas.append(float(gray.mean()))
                    contrasts.append(float(gray.std()))
                    half = gray.shape[1] // 2
                    a, b = float(gray[:, :half].mean() + 1), float(gray[:, half:].mean() + 1)
                    ratios.append(max(a, b) / min(a, b))
                    norm = cv2.resize(gray, (256, 256), interpolation=cv2.INTER_AREA)
                    sharp = float(cv2.Laplacian(norm, cv2.CV_64F).var())
                    blurs.append(sharp)
                    per["sharp"].append(sharp)
                else:
                    per["sharp"].append(0.0)
                heights.append((y1 - y0) / h)
                pixels.append(float(y1 - y0))
                mouths.append(m["mouth"])
                per["mouth"].append(m["mouth"])
                per["yaw"].append(m["yaw"])
                per["frontal"].append(1.0 if abs(m["yaw"]) < 15 and abs(m["pitch"]) < 0.12 else 0.0)
                nose = (m["nose_x"] / m["face_h"], m["nose_y"] / m["face_h"])
                head = 0.0
                if prev_nose is not None and prev_yaw is not None:
                    head = math.dist(nose, prev_nose) * 10 + abs(m["yaw"] - prev_yaw) / 10
                per["head"].append(head)
                prev_nose, prev_yaw = nose, m["yaw"]
                per["face"].append(1.0)
                face_box = (int(x0 * scale), int(y0 * scale), int(x1 * scale), int(y1 * scale))
            else:
                per["face"].append(0.0)
                for key in ("mouth", "frontal", "head", "sharp", "yaw"):
                    per[key].append(per[key][-1] if per[key] else 0.0)
                face_box = None
            if found:
                face_scale = max(1.0, (y1 - y0))
            hand_motion = 0.0
            if hand_points and prev_hands and len(prev_hands) == len(hand_points) and face_scale:
                hand_motion = sum(math.dist(a, b) for a, b in zip(hand_points, prev_hands)) / len(hand_points) / face_scale / step * 100
            prev_hands = hand_points or None
            # Motion between this frame and the one just before it (always consecutive, whatever the stride).
            if last_frame is not None:
                prev_small = cv2.cvtColor(cv2.resize(last_frame, (small.shape[1], small.shape[0]), interpolation=cv2.INTER_AREA)
                                          if scale < 1 else last_frame, cv2.COLOR_BGR2GRAY)
            if prev_small is not None and prev_small.shape == gray_small.shape:
                diff = cv2.absdiff(gray_small, prev_small)
                if face_box is not None:
                    fx0, fy0, fx1, fy1 = face_box
                    pad = int(0.15 * (fy1 - fy0))
                    diff[max(0, fy0 - pad):fy1 + pad, max(0, fx0 - pad):fx1 + pad] = 0
                per["frame_motion"].append(float(diff.mean()))
            per["body"].append(hand_motion)
            motions.append(hand_motion)
            prev_small = gray_small
            last_frame = frame
            index += 1
            if progress and total and index % 50 == 0:
                progress(min(1.0, index / total))
    finally:
        mesh.close()
        hands.close()
    sampled = max(1, len(per["face"]))
    stats.face_share = faces / sampled
    stats.multi_face_share = multi / sampled
    stats.face_height = _median(heights)
    stats.face_pixels = _median(pixels)
    stats.face_luma = _median(lumas)
    stats.face_contrast = _median(contrasts)
    stats.side_ratio = _median(ratios) if ratios else 1.0
    stats.blur = _median(blurs)
    yaws = [y for y, f in zip(per["yaw"], per["face"]) if f]
    stats.yaw_range = _percentile(yaws, 0.95) - _percentile(yaws, 0.05) if yaws else 0.0
    stats.frontal_share = sum(per["frontal"]) / sampled
    if mouths:
        mean = sum(mouths) / len(mouths)
        stats.mouth_activity = math.sqrt(sum((m - mean) ** 2 for m in mouths) / len(mouths))
    # Gestures: mean hand movement (percent of the face height per frame) over the frames, hands out of view count 0.
    stats.body_motion = sum(motions) / max(1, len(motions))
    stats.hands_share = hand_frames / sampled
    # Per-frame series at the clip's own sampling, for segmenting (the caller resamples to 25 fps when needed).
    stats.per_frame = {k: [round(v, 5) for v in vals] for k, vals in per.items()}
    stats.per_frame["stride"] = [float(step)]
    return stats
