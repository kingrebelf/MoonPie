"""Whole-body pose for a video, drawn the OpenPose way: the motion guide of a recast (op `video_prep`).

Two TorchScript models (Apache-2.0), no extra Python package:
  - YOLOX-L person detector  (hr16/yolox-onnx, yolox_l.torchscript.pt; input 1x3x640x640, output 1x8400x85, raw)
  - DWPose-L whole body 384x288 (hr16/DWPose-TorchScript-BatchSize5; input 5x3x384x288, SimCC outputs, 133 points)

The arithmetic is the one of the DWPose reference code (letterbox to 640 with grey 114, YOLOX grid decode, NMS 0.45,
persons scoring over 0.3; a 1.25x box warped to 288x384; SimCC arg-max at split ratio 2; COCO-WholeBody points
reordered to OpenPose's 18 body points with a neck, 6 foot, 68 face and 2 x 21 hand points). The drawing is the usual
ControlNet/VACE pose picture: coloured limbs on black, hand bones in rainbow hues, white face dots.

numpy and cv2 only at module level; torch is imported where a model runs. The geometry and the drawing are tested on a
CPU without the models (workers/cutout/tests/test_pose.py).
"""
from __future__ import annotations

import colorsys
import math
from typing import Any

import numpy as np

DET_SIZE = 640
POSE_W, POSE_H = 288, 384
POSE_BATCH = 5
MEAN = np.array([123.675, 116.28, 103.53], dtype=np.float32)
STD = np.array([58.395, 57.12, 57.375], dtype=np.float32)
VISIBLE = 0.3

BODY_LIMBS = [[2, 3], [2, 6], [3, 4], [4, 5], [6, 7], [7, 8], [2, 9], [9, 10], [10, 11], [2, 12], [12, 13], [13, 14],
              [2, 1], [1, 15], [15, 17], [1, 16], [16, 18]]
BODY_COLORS = [[255, 0, 0], [255, 85, 0], [255, 170, 0], [255, 255, 0], [170, 255, 0], [85, 255, 0], [0, 255, 0],
               [0, 255, 85], [0, 255, 170], [0, 255, 255], [0, 170, 255], [0, 85, 255], [0, 0, 255], [85, 0, 255],
               [170, 0, 255], [255, 0, 255], [255, 0, 170], [255, 0, 85]]
HAND_EDGES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [0, 9], [9, 10], [10, 11], [11, 12],
              [0, 13], [13, 14], [14, 15], [15, 16], [0, 17], [17, 18], [18, 19], [19, 20]]


# ------------------------------------------------------------------------------------------------ detector
def letterbox(image_bgr: np.ndarray, size: int = DET_SIZE) -> tuple[np.ndarray, float]:
    """YOLOX preprocessing: scale to fit, top-left on a grey (114) square, CHW float32 0..255. Returns (input, ratio)."""
    import cv2
    h, w = image_bgr.shape[:2]
    ratio = min(size / h, size / w)
    resized = cv2.resize(image_bgr, (max(1, int(w * ratio)), max(1, int(h * ratio))), interpolation=cv2.INTER_LINEAR)
    padded = np.full((size, size, 3), 114, dtype=np.uint8)
    padded[:resized.shape[0], :resized.shape[1]] = resized
    return np.ascontiguousarray(padded.transpose(2, 0, 1), dtype=np.float32), ratio


def decode_yolox(raw: np.ndarray, size: int = DET_SIZE) -> np.ndarray:
    """Raw YOLOX head output (N x 85) -> the same with centre/size in input pixels (grid offsets and strides applied)."""
    grids, strides = [], []
    for stride in (8, 16, 32):
        n = size // stride
        xv, yv = np.meshgrid(np.arange(n), np.arange(n))
        grids.append(np.stack((xv, yv), 2).reshape(-1, 2))
        strides.append(np.full((n * n, 1), stride))
    grid = np.concatenate(grids, 0).astype(np.float32)
    stride = np.concatenate(strides, 0).astype(np.float32)
    out = raw.astype(np.float32).copy()
    out[:, :2] = (out[:, :2] + grid) * stride
    out[:, 2:4] = np.exp(np.clip(out[:, 2:4], -20, 20)) * stride
    return out


def nms(boxes: np.ndarray, scores: np.ndarray, threshold: float = 0.45) -> list[int]:
    x1, y1, x2, y2 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
    areas = (x2 - x1 + 1) * (y2 - y1 + 1)
    order = scores.argsort()[::-1]
    keep = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        xx1, yy1 = np.maximum(x1[i], x1[order[1:]]), np.maximum(y1[i], y1[order[1:]])
        xx2, yy2 = np.minimum(x2[i], x2[order[1:]]), np.minimum(y2[i], y2[order[1:]])
        inter = np.maximum(0.0, xx2 - xx1 + 1) * np.maximum(0.0, yy2 - yy1 + 1)
        overlap = inter / (areas[i] + areas[order[1:]] - inter)
        order = order[np.where(overlap <= threshold)[0] + 1]
    return keep


def persons(raw: np.ndarray, ratio: float, score_min: float = 0.3, size: int = DET_SIZE) -> np.ndarray:
    """Person boxes (K x 5: x1, y1, x2, y2, score) in image pixels, best first, from the detector's raw output."""
    pred = decode_yolox(raw, size)
    scores = pred[:, 4] * pred[:, 5]  # objectness x class 0 (person)
    keep = scores > 0.1
    pred, scores = pred[keep], scores[keep]
    if pred.shape[0] == 0:
        return np.zeros((0, 5), dtype=np.float32)
    boxes = np.empty((pred.shape[0], 4), dtype=np.float32)
    boxes[:, 0] = pred[:, 0] - pred[:, 2] / 2
    boxes[:, 1] = pred[:, 1] - pred[:, 3] / 2
    boxes[:, 2] = pred[:, 0] + pred[:, 2] / 2
    boxes[:, 3] = pred[:, 1] + pred[:, 3] / 2
    boxes /= ratio
    picked = [i for i in nms(boxes, scores) if scores[i] > score_min]
    return np.concatenate([boxes[picked], scores[picked, None]], 1).astype(np.float32)


# ------------------------------------------------------------------------------------------------ pose
def box_center_scale(box: np.ndarray, padding: float = 1.25) -> tuple[np.ndarray, np.ndarray]:
    """Centre and size of the crop for a person box: padded, then widened or heightened to the model's 3:4 shape."""
    x1, y1, x2, y2 = (float(v) for v in box[:4])
    center = np.array([(x1 + x2) / 2, (y1 + y2) / 2], dtype=np.float32)
    w, h = (x2 - x1) * padding, (y2 - y1) * padding
    aspect = POSE_W / POSE_H
    if w > h * aspect:
        h = w / aspect
    else:
        w = h * aspect
    return center, np.array([w, h], dtype=np.float32)


def crop_person(image_bgr: np.ndarray, center: np.ndarray, scale: np.ndarray) -> np.ndarray:
    """The crop the pose model reads: CHW float32, normalised (the reference code normalises the BGR picture)."""
    import cv2
    half = scale / 2
    src = np.float32([[center[0] - half[0], center[1] - half[1]], [center[0] + half[0], center[1] - half[1]],
                      [center[0] - half[0], center[1] + half[1]]])
    dst = np.float32([[0, 0], [POSE_W, 0], [0, POSE_H]])
    warped = cv2.warpAffine(image_bgr, cv2.getAffineTransform(src, dst), (POSE_W, POSE_H), flags=cv2.INTER_LINEAR)
    return np.ascontiguousarray(((warped.astype(np.float32) - MEAN) / STD).transpose(2, 0, 1))


def decode_simcc(simcc_x: np.ndarray, simcc_y: np.ndarray, center: np.ndarray, scale: np.ndarray,
                 split_ratio: float = 2.0) -> tuple[np.ndarray, np.ndarray]:
    """SimCC outputs of one person (133 x 576, 133 x 768) -> points in image pixels (133 x 2) and scores (133)."""
    x_locs, y_locs = simcc_x.argmax(1), simcc_y.argmax(1)
    scores = np.minimum(simcc_x.max(1), simcc_y.max(1)).astype(np.float32)
    locs = np.stack([x_locs, y_locs], 1).astype(np.float32)
    locs[scores <= 0] = -1
    points = locs / split_ratio
    points = points / np.array([POSE_W, POSE_H], dtype=np.float32) * scale + center - scale / 2
    return points.astype(np.float32), scores


def to_openpose(points: np.ndarray, scores: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """COCO-WholeBody order (133) -> OpenPose order with a neck (134): body 0..17, feet 18..23, face 24..91,
    left hand 92..112, right hand 113..133."""
    info = np.concatenate([points, scores[:, None]], 1)
    neck = (info[5] + info[6]) / 2
    neck[2] = float(info[5, 2] > VISIBLE and info[6, 2] > VISIBLE)
    info = np.insert(info, 17, neck, axis=0)
    mmpose_idx = [17, 6, 8, 10, 7, 9, 12, 14, 16, 13, 15, 2, 1, 4, 3]
    openpose_idx = [1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17]  # 5 (L shoulder) and 11 (L hip) stay put
    out = info.copy()
    out[openpose_idx] = info[mmpose_idx]
    return out[:, :2].astype(np.float32), out[:, 2].astype(np.float32)


# ------------------------------------------------------------------------------------------------ drawing
def draw_pose(width: int, height: int, people: list[tuple[np.ndarray, np.ndarray]], hands: bool = True,
              face: bool = True) -> np.ndarray:
    """The pose picture (RGB uint8, black background) for people given as (134 x 2 points in pixels, 134 scores)."""
    import cv2
    canvas = np.zeros((height, width, 3), dtype=np.uint8)
    unit = max(width, height) / 512.0
    stick = max(2, round(4 * unit))
    for points, scores in people:
        body, body_ok = points[:18], scores[:18] > VISIBLE
        for (a, b), color in zip(BODY_LIMBS, BODY_COLORS):
            a, b = a - 1, b - 1
            if not (body_ok[a] and body_ok[b]):
                continue
            (xa, ya), (xb, yb) = body[a], body[b]
            length = math.hypot(xa - xb, ya - yb)
            angle = math.degrees(math.atan2(ya - yb, xa - xb))
            polygon = cv2.ellipse2Poly((int((xa + xb) / 2), int((ya + yb) / 2)), (int(length / 2), stick), int(angle), 0, 360, 1)
            cv2.fillConvexPoly(canvas, polygon, color)
    canvas = (canvas * 0.6).astype(np.uint8)
    for points, scores in people:
        for i in range(18):
            if scores[i] > VISIBLE:
                cv2.circle(canvas, (int(points[i, 0]), int(points[i, 1])), stick, BODY_COLORS[i], thickness=-1)
        if hands:
            for start in (92, 113):
                hand, ok = points[start:start + 21], scores[start:start + 21] > VISIBLE
                for n, (a, b) in enumerate(HAND_EDGES):
                    if ok[a] and ok[b]:
                        rgb = colorsys.hsv_to_rgb(n / float(len(HAND_EDGES)), 1.0, 1.0)
                        cv2.line(canvas, (int(hand[a, 0]), int(hand[a, 1])), (int(hand[b, 0]), int(hand[b, 1])),
                                 [int(c * 255) for c in rgb], thickness=max(1, round(2 * unit)))
                for i in range(21):
                    if ok[i]:
                        cv2.circle(canvas, (int(hand[i, 0]), int(hand[i, 1])), max(2, round(3 * unit)), (0, 0, 255), thickness=-1)
        if face:
            for i in range(24, 92):
                if scores[i] > VISIBLE:
                    cv2.circle(canvas, (int(points[i, 0]), int(points[i, 1])), max(1, round(2 * unit)), (255, 255, 255), thickness=-1)
    return canvas


def iou(a: np.ndarray, b: np.ndarray) -> float:
    x1, y1, x2, y2 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return float(inter / union) if union > 0 else 0.0


def follow(boxes: np.ndarray, previous: np.ndarray | None) -> int | None:
    """Which detection is "the" person: the largest one at first, then the one that overlaps the previous choice most
    (the largest again when none overlaps: a cut, or the person left and came back)."""
    if boxes.shape[0] == 0:
        return None
    areas = (boxes[:, 2] - boxes[:, 0]) * (boxes[:, 3] - boxes[:, 1])
    if previous is not None:
        overlaps = [iou(box, previous) for box in boxes]
        best = int(np.argmax(overlaps))
        if overlaps[best] > 0.1:
            return best
    return int(np.argmax(areas))


def box_region(width: int, height: int, box: np.ndarray, margin: float = 0.18) -> tuple[int, int, int, int]:
    """The person's box with a margin, clipped to the frame: where a person mask may be."""
    bw, bh = box[2] - box[0], box[3] - box[1]
    pad = margin * max(bw, bh)
    return (max(0, int(box[0] - pad)), max(0, int(box[1] - pad)), min(width, int(math.ceil(box[2] + pad))),
            min(height, int(math.ceil(box[3] + pad))))


def face_box(points: np.ndarray, scores: np.ndarray, width: int, height: int, scale: float = 1.5) -> tuple[int, int, int, int] | None:
    """A square around the 68 face points (OpenPose order 24..91), `scale` times their extent, inside the frame.
    None when fewer than a third of the points were found. Used for the face clip an animation model reads the
    expression from (Wan Animate: 512 x 512 crops)."""
    ok = scores[24:92] > VISIBLE
    if int(ok.sum()) < 23:
        return None
    face = points[24:92][ok]
    x1, y1, x2, y2 = face[:, 0].min(), face[:, 1].min(), face[:, 0].max(), face[:, 1].max()
    side = max(x2 - x1, y2 - y1) * scale
    side = float(min(side, width, height))
    if side < 8:
        return None
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    left = int(round(min(max(0.0, cx - side / 2), width - side)))
    top = int(round(min(max(0.0, cy - side / 2), height - side)))
    return left, top, left + int(side), top + int(side)


# ------------------------------------------------------------------------------------------------ models
class PoseModels:
    """The detector and the pose model on one device."""

    def __init__(self, det_path: str, pose_path: str, device: str = "cuda:0", half: bool = False):
        import torch
        self.torch = torch
        self.device = device
        self.det = torch.jit.load(det_path, map_location=device).eval()
        self.pose = torch.jit.load(pose_path, map_location=device).eval()

    def detect(self, image_bgr: np.ndarray) -> np.ndarray:
        torch = self.torch
        blob, ratio = letterbox(image_bgr)
        with torch.inference_mode():
            raw = self.det(torch.from_numpy(blob)[None].to(self.device))
        return persons(raw[0].float().cpu().numpy(), ratio)

    def keypoints(self, image_bgr: np.ndarray, boxes: np.ndarray) -> list[tuple[np.ndarray, np.ndarray]]:
        """OpenPose-order points and scores for each box."""
        torch = self.torch
        crops, geometry = [], []
        for box in boxes:
            center, scale = box_center_scale(box)
            geometry.append((center, scale))
            crops.append(crop_person(image_bgr, center, scale))
        out: list[tuple[np.ndarray, np.ndarray]] = []
        for start in range(0, len(crops), POSE_BATCH):
            chunk = crops[start:start + POSE_BATCH]
            batch = np.zeros((POSE_BATCH, 3, POSE_H, POSE_W), dtype=np.float32)  # the model was traced for 5 crops
            batch[:len(chunk)] = np.stack(chunk)
            with torch.inference_mode():
                sx, sy = self.pose(torch.from_numpy(batch).to(self.device))
            sx, sy = sx.float().cpu().numpy(), sy.float().cpu().numpy()
            for n in range(len(chunk)):
                center, scale = geometry[start + n]
                out.append(to_openpose(*decode_simcc(sx[n], sy[n], center, scale)))
        return out


def summary(points: np.ndarray, scores: np.ndarray) -> dict[str, Any]:
    return {"body": int((scores[:18] > VISIBLE).sum()), "face": int((scores[24:92] > VISIBLE).sum()),
            "hands": int((scores[92:134] > VISIBLE).sum())}
