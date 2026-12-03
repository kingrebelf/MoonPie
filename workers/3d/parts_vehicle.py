"""Heuristic part detection for vehicles on a generated mesh (Y up): wheels, mirrors and glass.

Works on the full-resolution base mesh and returns one label per face. Wheels are found from the tyre-dark surfaces at the
lower corners and carved as cylinders; mirrors are the surfaces sticking out sideways at belt height; glass is the
non-red, blue/grey-tinted surface in the upper body.
"""
from __future__ import annotations

from typing import Any

import numpy as np
from sklearn.cluster import KMeans

BODY, WHEEL_FL, WHEEL_FR, WHEEL_RL, WHEEL_RR, GLASS, MIRROR_L, MIRROR_R, WIPER = range(9)
# Which end of the car is the front can't be told reliably from geometry alone, so wheels and mirrors are numbered
# instead of named front/rear/left/right (rename them in the Parts list).
NAMES = {BODY: "Body", WHEEL_FL: "Wheel 1", WHEEL_FR: "Wheel 2", WHEEL_RL: "Wheel 3",
         WHEEL_RR: "Wheel 4", GLASS: "Windows", MIRROR_L: "Mirror 1", MIRROR_R: "Mirror 2", WIPER: "Wipers"}


def find_wipers(centroid, normal, color, labels, along, up, length_axis, height) -> np.ndarray:
    """Dark parts lying on top of the windshield: faces just above the fitted glass plane inside its outline."""
    wipers = np.zeros(len(labels), dtype=bool)
    glass = labels == GLASS
    if glass.sum() < 500:
        return wipers
    span = float(along.max() - along.min())
    low_end = up[along < along.min() + 0.12 * span].mean()
    high_end = up[along > along.max() - 0.12 * span].mean()
    front = -1.0 if low_end < high_end else 1.0                 # the lower end of the profile is the nose
    forward = normal[:, length_axis] * front
    middle = (along.min() + along.max()) / 2
    sloped = glass & (normal[:, 1] > 0.25) & (normal[:, 1] < 0.97) & (forward > 0.1) & ((along - middle) * front > 0)
    if sloped.sum() < 300:
        return wipers
    mean_normal = normal[sloped].mean(axis=0)
    mean_normal /= np.linalg.norm(mean_normal)
    inliers = np.flatnonzero(sloped & (normal @ mean_normal > 0.93))
    if len(inliers) < 300:
        return wipers
    points = centroid[inliers]
    origin = points.mean(axis=0)
    _, _, vt = np.linalg.svd(points - origin, full_matrices=False)
    plane_normal = vt[2] if vt[2] @ mean_normal > 0 else -vt[2]
    from scipy import ndimage

    rel = centroid - origin
    h = rel @ plane_normal                                   # height above the glass plane
    u, v = rel @ vt[0], rel @ vt[1]
    # the windshield's real outline: where the sloped glass faces project onto the plane (not a bounding rectangle)
    u_lo, u_hi = np.percentile(u[sloped], [0.5, 99.5])
    v_lo, v_hi = np.percentile(v[sloped], [0.5, 99.5])
    grid_size = 160
    ui = np.clip(((u - u_lo) / (u_hi - u_lo + 1e-9) * (grid_size - 1)).astype(int), 0, grid_size - 1)
    vi = np.clip(((v - v_lo) / (v_hi - v_lo + 1e-9) * (grid_size - 1)).astype(int), 0, grid_size - 1)
    grid = np.zeros((grid_size, grid_size), dtype=bool)
    grid[ui[sloped], vi[sloped]] = True
    grid = ndimage.binary_erosion(ndimage.binary_fill_holes(ndimage.binary_closing(grid, iterations=3)), iterations=2)
    inside = grid[ui, vi] & (u >= u_lo) & (u <= u_hi) & (v >= v_lo) & (v <= v_hi)
    dark = color.max(axis=1) < 0.22
    return inside & dark & (h > 0.008 * height) & (h < 0.10 * height)


def face_geometry(vertices: np.ndarray, faces: np.ndarray, colors: np.ndarray):
    tri = vertices[faces]
    centroid = tri.mean(axis=1).astype(np.float32)
    normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]).astype(np.float32)
    normal /= np.linalg.norm(normal, axis=1, keepdims=True) + 1e-12
    color = (colors[faces].astype(np.float32) / 255.0).mean(axis=1)
    return centroid, normal, color


def exterior_faces(centroid: np.ndarray, normal: np.ndarray, lo: np.ndarray, hi: np.ndarray,
                   resolution: int = 256, steps: int = 56) -> np.ndarray:
    """Faces on the outside of the model: a ray along the face normal (either direction) leaves the car unobstructed.

    Interior surfaces (cabin, engine bay, wheel wells) are blocked both ways, so they are excluded. Generated meshes have
    unreliable face orientation, which is why both directions are tried."""
    from scipy import ndimage

    size = float((hi - lo).max()) * 1.02
    cell = size / resolution
    origin = (lo + hi) / 2 - size / 2
    index = np.clip(((centroid - origin) / cell).astype(np.int32), 0, resolution - 1)
    occupied = np.zeros((resolution,) * 3, dtype=bool)
    occupied[index[:, 0], index[:, 1], index[:, 2]] = True
    occupied = ndimage.binary_dilation(occupied, iterations=1)
    exterior = np.zeros(len(centroid), dtype=bool)
    chunk = 200_000
    for start in range(0, len(centroid), chunk):
        c, n = centroid[start:start + chunk], normal[start:start + chunk]
        escaped = np.zeros(len(c), dtype=bool)
        for sign in (1.0, -1.0):
            blocked = np.zeros(len(c), dtype=bool)
            for t in range(3, steps + 3):
                p = np.floor((c + sign * n * (t * cell) - origin) / cell).astype(np.int32)
                inside = np.all((p >= 0) & (p < resolution), axis=1)
                pi = np.clip(p, 0, resolution - 1)
                blocked |= inside & occupied[pi[:, 0], pi[:, 1], pi[:, 2]]
            escaped |= ~blocked
        exterior[start:start + chunk] = escaped
    return exterior


def count_spokes(angles: np.ndarray, radial: np.ndarray, rim_radius: float) -> int | None:
    """Number of spokes of a wheel, from how the bright rim surface is spread around the wheel axis (None = unclear)."""
    from scipy.ndimage import gaussian_filter1d
    from scipy.signal import find_peaks

    zone = (radial > 0.3 * rim_radius) & (radial < 0.9 * rim_radius)
    if zone.sum() < 200:
        return None
    hist, _ = np.histogram(angles[zone], bins=180, range=(-np.pi, np.pi))
    smooth = gaussian_filter1d(hist.astype(np.float32), 2.0, mode="wrap")
    padded = np.concatenate([smooth, smooth, smooth])
    peaks, _ = find_peaks(padded, prominence=0.25 * smooth.max(), distance=6)
    count = int(np.sum((peaks >= 180) & (peaks < 360)))
    return count if 3 <= count <= 16 else None


def detect_vehicle(vertices: np.ndarray, faces: np.ndarray, colors: np.ndarray) -> dict[str, Any]:
    centroid, normal, color = face_geometry(vertices, faces, colors)
    lo, hi = vertices.min(axis=0), vertices.max(axis=0)
    height = float(hi[1] - lo[1])
    extent = hi - lo
    length_axis = 0 if extent[0] >= extent[2] else 2
    width_axis = 2 if length_axis == 0 else 0
    width_center = float((lo[width_axis] + hi[width_axis]) / 2)
    along = centroid[:, length_axis]
    up = centroid[:, 1]
    side = centroid[:, width_axis] - width_center
    half_width = float(np.percentile(np.abs(side), 98))
    labels = np.zeros(len(faces), dtype=np.int16)
    found: list[dict[str, Any]] = []

    # ---- wheels: the rim discs are bright, low, side-facing surfaces; they cluster once per axle and side.
    ground = float(lo[1])
    lateral_normal = np.abs(normal[:, width_axis]) > 0.45
    rim = (color.min(axis=1) > 0.5) & (up < ground + 0.45 * height) & lateral_normal & (np.abs(side) > 0.35 * half_width)
    idx = np.flatnonzero(rim)
    if len(idx) > 300:
        axle = KMeans(n_clusters=2, n_init=4, random_state=0).fit_predict(along[idx, None])
        order = np.argsort([along[idx[axle == k]].mean() for k in (0, 1)])  # rank 0 = lower coordinate along the length
        for rank, k in enumerate(order):
            for sign in (-1, 1):
                sel = idx[(axle == k) & (np.sign(side[idx]) == sign)]
                if len(sel) < 100:
                    continue
                l0, l1 = np.percentile(along[sel], [3, 97])
                u0, u1 = np.percentile(up[sel], [3, 97])
                centre_along, centre_up = float((l0 + l1) / 2), float((u0 + u1) / 2)
                radius = centre_up - ground  # tyres rest on the ground, so radius = rim-centre height
                if not 0.08 * height < radius < 0.65 * height:
                    continue
                outer = float(np.percentile(np.abs(side[sel]), 97))
                rim_dist = np.hypot(along[sel] - centre_along, up[sel] - centre_up)
                rim_radius = float(np.percentile(rim_dist, 95))
                rim_color = [float(c) for c in np.median(color[sel], axis=0)]
                found.append({"axle": rank, "sign": sign, "along": centre_along, "up": centre_up, "radius": float(radius),
                              "outer": outer, "inner": float(max(outer - 0.85 * radius, 0.2 * half_width)),
                              "rim_radius": min(rim_radius, 0.9 * float(radius)), "rim_color": rim_color,
                              "spokes": count_spokes(np.arctan2(up[sel] - centre_up, along[sel] - centre_along), rim_dist, rim_radius)})
    wheel_ids = {}
    for w in found:
        # which corner is which: "front" = the end whose coordinate is larger along the length axis (arbitrary but stable)
        label = {(0, -1): WHEEL_FL, (0, 1): WHEEL_FR, (1, -1): WHEEL_RL, (1, 1): WHEEL_RR}[(w["axle"], w["sign"])]
        margin = 0.03 * height
        lateral = np.abs(side) * (np.sign(side) == w["sign"])
        radial = np.hypot(along - w["along"], up - w["up"])
        inside = ((radial <= 1.08 * w["radius"]) & (lateral >= w["inner"]) & (lateral <= w["outer"] + margin) & (labels == BODY))
        labels[inside] = label
        # tyre rubber colour: the dark outer ring of the wheel
        tyre = inside & (radial > 0.8 * w["radius"]) & (color.max(axis=1) < 0.3)
        w["tire_color"] = [float(c) for c in (np.median(color[tyre], axis=0) if tyre.sum() > 50 else (0.04, 0.04, 0.04))]
        w["label"] = label
        wheel_ids[label] = w

    # ---- mirrors: surfaces sticking out sideways at belt height
    length = float(along.max() - along.min())
    # mirrors sit by the cabin, well away from the car's ends (where spoilers and bumper corners also stick out)
    band = (up > lo[1] + 0.42 * height) & (up < lo[1] + 0.8 * height) & (labels == BODY) \
        & (along > along.min() + 0.2 * length) & (along < along.max() - 0.2 * length)
    if band.sum() > 1000:
        edges = np.linspace(along.min() + 0.2 * length, along.max() - 0.2 * length, 49)
        for sign, label in ((-1, MIRROR_L), (1, MIRROR_R)):
            members = np.flatnonzero(band & (np.sign(side) == sign))
            if len(members) < 500:
                continue
            reach = np.abs(side[members])
            slot = np.clip(np.digitize(along[members], edges) - 1, 0, len(edges) - 2)
            slice_max = np.array([reach[slot == k].max() if (slot == k).any() else np.nan for k in range(len(edges) - 1)])
            baseline = float(np.nanmedian(slice_max))        # how far out the plain body side reaches along the car
            tip = int(np.nanargmax(slice_max))
            if slice_max[tip] < baseline * 1.04:             # nothing sticks out noticeably: no mirrors on this side
                continue
            tip_face = members[reach.argmax()]
            near = (np.abs(along[members] - along[tip_face]) < 0.06 * length) & \
                   (np.abs(up[members] - up[tip_face]) < 0.16 * height) & (reach > baseline * 0.995)
            labels[members[near]] = label

    # ---- glass: bluish / grey, not red, not near-white, in the upper body
    exterior = exterior_faces(centroid, normal, lo, hi)
    upper = (up > lo[1] + 0.45 * height) & (labels == BODY) & exterior
    r, g, b = color[:, 0], color[:, 1], color[:, 2]
    glass = upper & (b >= r - 0.03) & (color.max(axis=1) < 0.75) & (color.max(axis=1) - color.min(axis=1) < 0.35)
    labels[glass] = GLASS

    # ---- windscreen wipers: dark, thin, lying on the windshield. Tested only as an unlabelled extra part.
    wipers = find_wipers(centroid, normal, color, labels, along, up, length_axis, height)
    labels[wipers & (labels != BODY)] = WIPER
    labels[wipers & (labels == BODY)] = WIPER

    present = sorted(set(int(v) for v in np.unique(labels)))
    parts = [{"id": i, "name": NAMES[i]} for i in present]
    counts = [w["spokes"] for w in wheel_ids.values() if w.get("spokes")]
    spokes = int(round(float(np.median(counts)))) if len(counts) >= 2 else None   # all four wheels of a car share one style
    return {"labels": labels, "parts": parts, "wheels": wheel_ids, "spokes": spokes,
            "axes": {"length": length_axis, "width": width_axis, "width_center": width_center},
            "height": height, "ground": ground}
