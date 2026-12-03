"""Parametric replacement parts for detected vehicle components (wheels today; lights and mirrors can join the same library).

Every builder returns plain mesh parts in the same canonical frame as the generated model (Y up), sized and placed from the
detected wheel, so the replacements are perfectly uniform no matter how rough the generated geometry was.
"""
from __future__ import annotations

from typing import Any

import numpy as np

RIM_STYLES = ("auto", "spoke", "disc")


def _unit(v) -> np.ndarray:
    v = np.asarray(v, dtype=np.float64)
    return v / np.linalg.norm(v)


def _smooth_normals(vertices: np.ndarray, faces: np.ndarray) -> np.ndarray:
    tri = vertices[faces]
    fn = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    normals = np.zeros_like(vertices)
    for k in range(3):
        np.add.at(normals, faces[:, k], fn)
    length = np.linalg.norm(normals, axis=1, keepdims=True)
    return (normals / np.maximum(length, 1e-12)).astype(np.float32)


def _orient_outward(vertices: np.ndarray, faces: np.ndarray) -> np.ndarray:
    """Flip the winding of a closed mesh when its signed volume is negative (normals pointing inward)."""
    tri = vertices[faces]
    volume = np.einsum("ij,ij->i", tri[:, 0], np.cross(tri[:, 1], tri[:, 2])).sum() / 6.0
    return faces[:, ::-1] if volume < 0 else faces


def _lathe(profile: np.ndarray, origin, e1, e2, axis, segments: int = 96, closed: bool = True):
    """Revolve a (radius, offset-along-axis) profile around `axis`. Returns smooth-shaded vertices, faces, normals."""
    angles = np.linspace(0, 2 * np.pi, segments, endpoint=False)
    ring = np.cos(angles)[:, None] * e1[None] + np.sin(angles)[:, None] * e2[None]          # (J, 3)
    verts = origin[None, None] + profile[None, :, 0:1] * ring[:, None, :] + profile[None, :, 1:2] * axis[None, None, :]
    verts = verts.reshape(-1, 3)
    count = len(profile)
    faces = []
    for j in range(segments):
        jn = (j + 1) % segments
        for k in range(count if closed else count - 1):
            kn = (k + 1) % count
            a, b, c, d = j * count + k, j * count + kn, jn * count + kn, jn * count + k
            faces.append((a, b, c))
            faces.append((a, c, d))
    faces = np.asarray(faces, dtype=np.int32)
    if closed:
        faces = _orient_outward(verts, faces)
    return verts.astype(np.float32), faces, None


def _flat(vertices: np.ndarray, faces: np.ndarray, reference: np.ndarray | None = None):
    """Un-weld a mesh so every face keeps its own hard-edged normal. Faces are made to point away from `reference`."""
    tri = vertices[faces]
    normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    if reference is not None:
        flip = np.einsum("ij,ij->i", normal, tri.mean(axis=1) - reference) < 0
        faces = faces.copy()
        faces[flip] = faces[flip][:, ::-1]
        tri = vertices[faces]
        normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-12)
    verts = tri.reshape(-1, 3).astype(np.float32)
    return verts, np.arange(len(verts), dtype=np.int32).reshape(-1, 3), np.repeat(normal, 3, axis=0).astype(np.float32)


def _merge(pieces: list[tuple[np.ndarray, np.ndarray, np.ndarray | None, np.ndarray]]):
    verts, faces, normals, colors, offset = [], [], [], [], 0
    for v, f, n, c in pieces:
        if n is None:
            n = _smooth_normals(v, f)
        verts.append(v); faces.append(f + offset); normals.append(n); colors.append(c)
        offset += len(v)
    return (np.concatenate(verts), np.concatenate(faces).astype(np.int32), np.concatenate(normals),
            np.concatenate(colors).astype(np.uint8))


def _rgb8(color) -> np.ndarray:
    return np.clip(np.asarray(color, dtype=np.float64) * 255, 0, 255).astype(np.uint8)


def _prism_spoke(origin, e1, e2, axis, theta, rho0, rho1, width0, width1, w_front, thickness):
    """A tapered beam running outward from the hub at angle theta."""
    radial = np.cos(theta) * e1 + np.sin(theta) * e2
    tangent = -np.sin(theta) * e1 + np.cos(theta) * e2
    corners = []
    for rho, half in ((rho0, width0 / 2), (rho1, width1 / 2)):
        for side in (-1, 1):
            for depth in (0.0, -thickness):
                corners.append(origin + rho * radial + side * half * tangent + (w_front + depth) * axis)
    v = np.array(corners)
    # corner order per end: (side -1, front), (side -1, back), (side +1, front), (side +1, back)
    quads = [(0, 2, 6, 4), (1, 5, 7, 3), (0, 4, 5, 1), (2, 3, 7, 6), (0, 1, 3, 2), (4, 6, 7, 5)]
    faces = np.array([f for q in quads for f in ((q[0], q[1], q[2]), (q[0], q[2], q[3]))], dtype=np.int32)
    return _flat(v, faces, reference=v.mean(axis=0))


def build_wheel(info: dict[str, Any], axes: dict[str, Any], spokes: int | None, style: str = "auto") -> list[dict[str, Any]]:
    """A round tyre and a clean rim for one detected wheel. Returns two mesh parts (tyre, rim)."""
    la, wa, wc = int(axes["length"]), int(axes["width"]), float(axes["width_center"])
    e1 = np.zeros(3); e1[la] = 1.0
    e2 = np.array([0.0, 1.0, 0.0])
    sign = int(info["sign"])
    axis = np.zeros(3); axis[wa] = float(sign)                                  # outward, away from the car's centre line
    radius, rim_r = float(info["radius"]), float(info["rim_radius"])
    outer, inner = float(info["outer"]), float(info["inner"])
    tyre_outer = outer + 0.02 * radius
    centre_lat = (tyre_outer + inner) / 2
    half_width = (tyre_outer - inner) / 2
    origin = np.zeros(3)
    origin[la], origin[1], origin[wa] = info["along"], info["up"], wc + sign * centre_lat

    # ---- tyre: rounded-shoulder profile revolved around the axle
    shoulder = min(0.38 * half_width, 0.5 * (radius - rim_r))
    arc = np.linspace(np.pi / 2, 0, 9)
    top = np.stack([radius - shoulder + shoulder * np.cos(arc), half_width - shoulder + shoulder * np.sin(arc)], axis=1)
    low = np.linspace(0, -np.pi / 2, 9)
    bottom = np.stack([radius - shoulder + shoulder * np.cos(low), -(half_width - shoulder) + shoulder * np.sin(low)], axis=1)
    bead = rim_r * 1.0
    profile = np.concatenate([
        [[bead * 0.94, half_width * 0.9], [bead * 1.04, half_width * 1.0], [(bead + radius - shoulder) / 2, half_width * 1.03]],
        top, [[radius, 0.0]], bottom,
        [[(bead + radius - shoulder) / 2, -half_width * 1.03], [bead * 1.04, -half_width * 1.0], [bead * 0.94, -half_width * 0.9]],
    ])
    tv, tf, _ = _lathe(profile, origin, e1, e2, axis, segments=120)
    tyre = {"name": "tyre", "vertices": tv, "faces": tf, "normals": _smooth_normals(tv, tf), "uv": None, "colors": None,
            "color": [*(np.clip(np.asarray(info.get("tire_color", (0.04, 0.04, 0.04))) * 0.45, 0.015, 0.16)), 1.0],
            "metallic": 0.0, "roughness": 0.92}

    # ---- rim: lip, recessed back, hub and spokes (or a dished disc)
    rim_col = _rgb8(np.clip(np.asarray(info.get("rim_color", (0.7, 0.7, 0.72))) * 1.0, 0.05, 0.95))
    dark = _rgb8((0.035, 0.035, 0.04))
    hub_col = _rgb8(np.asarray(info.get("rim_color", (0.7, 0.7, 0.72))) * 0.75)
    w_front = (outer - 0.06 * radius) - centre_lat                                   # the rim face sits just inside the tyre edge
    depth = 0.2 * rim_r
    pieces = []
    lip_profile = np.array([[rim_r * 0.9, w_front - 0.05 * radius], [rim_r * 1.0, w_front - 0.05 * radius],
                            [rim_r * 1.03, w_front - 0.02 * radius], [rim_r * 1.0, w_front + 0.015 * radius],
                            [rim_r * 0.93, w_front + 0.005 * radius]])
    lv, lf, _ = _lathe(lip_profile, origin, e1, e2, axis, segments=96)
    pieces.append((lv, lf, None, np.tile(rim_col, (len(lv), 1))))
    barrel = np.array([[rim_r * 0.9, w_front - 0.05 * radius], [rim_r * 0.9, w_front - depth - 0.02 * radius],
                       [rim_r * 0.82, w_front - depth - 0.02 * radius], [rim_r * 0.82, w_front - 0.05 * radius]])
    bv, bf, _ = _lathe(barrel, origin, e1, e2, axis, segments=96)
    pieces.append((bv, bf, None, np.tile(dark, (len(bv), 1))))
    back = np.array([[0.0, w_front - depth - 0.03 * radius], [rim_r * 0.9, w_front - depth - 0.03 * radius],
                     [rim_r * 0.9, w_front - depth - 0.015 * radius], [0.0, w_front - depth - 0.015 * radius]])
    kv, kf, _ = _lathe(back, origin, e1, e2, axis, segments=64)
    pieces.append((kv, kf, None, np.tile(dark, (len(kv), 1))))
    hub_r = 0.2 * rim_r
    hub = np.array([[0.0, w_front + 0.035 * radius], [hub_r * 0.8, w_front + 0.035 * radius], [hub_r, w_front + 0.012 * radius],
                    [hub_r, w_front - depth], [0.0, w_front - depth]])
    hv, hf, _ = _lathe(hub, origin, e1, e2, axis, segments=48)
    pieces.append((hv, hf, None, np.tile(hub_col, (len(hv), 1))))

    use_spokes = style == "spoke" or (style == "auto" and spokes is not None)
    if use_spokes:
        n = int(spokes or 5)
        rho0, rho1 = hub_r * 0.85, rim_r * 0.94
        width0 = min(0.36 * rim_r, 0.62 * 2 * np.pi * rho0 / n)
        for i in range(n):
            sv, sf, sn = _prism_spoke(origin, e1, e2, axis, np.pi / 2 + 2 * np.pi * i / n, rho0, rho1, width0, width0 * 0.62,
                                      w_front - 0.005 * radius, 0.06 * rim_r + 0.02 * radius)
            pieces.append((sv, sf, sn, np.tile(rim_col, (len(sv), 1))))
    else:  # a dished disc / hubcap
        disc = np.array([[hub_r, w_front + 0.012 * radius], [rim_r * 0.5, w_front - 0.03 * radius],
                         [rim_r * 0.93, w_front - 0.012 * radius], [rim_r * 0.93, w_front - 0.04 * radius],
                         [rim_r * 0.5, w_front - 0.055 * radius], [hub_r, w_front - 0.03 * radius]])
        dv, df, _ = _lathe(disc, origin, e1, e2, axis, segments=96)
        pieces.append((dv, df, None, np.tile(rim_col, (len(dv), 1))))
    rv, rf, rn, rc = _merge(pieces)
    rim = {"name": "rim", "vertices": rv, "faces": rf, "normals": rn, "uv": None, "colors": rc, "color": None,
           "metallic": 0.85, "roughness": 0.32}
    return [tyre, rim]
