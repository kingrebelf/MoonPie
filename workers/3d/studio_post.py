"""Mesh post-processing for the TRELLIS Studio: cleanup, decimation, parts, UV baking and export.

Everything here is CPU-only and works on the base mesh a generation worker wrote to
<source_dir>/mesh.npz (Y-up vertices, faces, six-channel vertex attributes).

Moon-Pie port of ai3d/studio/services/studio_post.py. The algorithms are unchanged; the edits (all marked "Moon-Pie:")
replace the flat outputs/3d directory + job-id file names by a JobRef that carries the paths (see README.md).
"""
from __future__ import annotations

import base64
import glob
import hashlib
import io
import json
import os
import sys
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import zipfile
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy import ndimage, sparse
from scipy.sparse import csgraph
from scipy.spatial import cKDTree

def _runtime_root() -> str:
    """The worker runtime root (MOONPIE_RUNTIME, passed by the server; else workers/paths.local.json, else the default)."""
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))
        from moonpie_worker.paths import resolve_roots
        return resolve_roots()["MOONPIE_RUNTIME"]
    except Exception:  # noqa: BLE001 - imported outside the worker tree: fall back to the environment
        return os.environ.get("MOONPIE_RUNTIME") or str(Path.home() / "moonpie-data" / "runtime")


TOOLS_DIR = Path(os.environ.get("STUDIO_TOOLS_DIR") or Path(_runtime_root()) / "tools")
MAX_BAKE_FACES = 400_000
FORMATS = {
    "glb": ("model/gltf-binary", "glb"),
    "gltf": ("application/zip", "zip"),
    "obj": ("application/zip", "zip"),
    "fbx": ("application/octet-stream", "fbx"),
    "blend": ("application/octet-stream", "blend"),
    "usdz": ("model/vnd.usdz+zip", "usdz"),
    "stl": ("model/stl", "stl"),
    "ply": ("application/octet-stream", "ply"),
    "npz": ("application/x-npz", "npz"),
    "gaussian": ("application/octet-stream", "ply"),
}


# Moon-Pie: the legacy code addressed every artefact as OUTPUT_DIR/<job_id><suffix>. Here the value passed around as
# `job_id` is a JobRef: a str (the generation job's output directory, so it still works as cache key) that also carries
# where the parts file lives, whether this job may write it, the baked PBR GLB and the export file stem.
JOB_FILES = {".npz": "mesh.npz", ".gaussian.ply": "gaussian.ply", ".t2vox.pt": "voxels.t2vox.pt"}


class JobRef(str):
    parts: Path | None
    parts_writable: bool
    pbr_glb: Path | None
    stem: str | None

    def __new__(cls, source_dir: str | Path, parts: str | Path | None = None, parts_writable: bool = False,
                pbr_glb: str | Path | None = None, stem: str | None = None) -> "JobRef":
        self = super().__new__(cls, str(source_dir))
        self.parts = Path(parts) if parts is not None else None
        self.parts_writable = bool(parts_writable)
        self.pbr_glb = Path(pbr_glb) if pbr_glb is not None else None
        self.stem = stem
        return self


def job_path(job_id: str, suffix: str) -> Path:
    if not isinstance(job_id, JobRef):
        raise ValueError("Invalid job id")
    if suffix == ".parts.npz":
        return job_id.parts if job_id.parts is not None else Path(job_id) / "parts.npz"
    return Path(job_id) / JOB_FILES[suffix]


# --------------------------------------------------------------------------- mesh basics

@dataclass
class Mesh:
    vertices: np.ndarray  # (N, 3) float32
    faces: np.ndarray     # (F, 3) int32
    colors: np.ndarray    # (N, 3) uint8


class Base:
    """The dense generated mesh plus a lazily built KD-tree for colour lookups."""

    def __init__(self, mesh: Mesh, resolution: int):
        self.mesh = mesh
        self.resolution = resolution
        self._tree: cKDTree | None = None
        self._face_centroids: np.ndarray | None = None
        self._face_tree: cKDTree | None = None
        self._lock = threading.Lock()

    @property
    def tree(self) -> cKDTree:
        with self._lock:
            if self._tree is None:
                self._tree = cKDTree(self.mesh.vertices)
            return self._tree

    @property
    def face_centroids(self) -> np.ndarray:
        with self._lock:
            if self._face_centroids is None:
                self._face_centroids = self.mesh.vertices[self.mesh.faces].mean(axis=1).astype(np.float32)
            return self._face_centroids

    @property
    def face_tree(self) -> cKDTree:
        centroids = self.face_centroids
        with self._lock:
            if self._face_tree is None:
                self._face_tree = cKDTree(centroids)
            return self._face_tree


_base_cache: "OrderedDict[str, Base]" = OrderedDict()
_base_lock = threading.Lock()


def load_base(job_id: str) -> Base:
    with _base_lock:
        if job_id in _base_cache:
            _base_cache.move_to_end(job_id)
            return _base_cache[job_id]
    path = job_path(job_id, ".npz")
    if not path.is_file():
        raise FileNotFoundError("Mesh geometry is not available for this job")
    with np.load(path) as data:
        vertices = np.ascontiguousarray(data["vertices"], dtype=np.float32)
        faces = np.ascontiguousarray(data["faces"], dtype=np.int32)
        attrs = np.asarray(data["vertex_attrs"], dtype=np.float32)
        resolution = int(data["resolution"]) if "resolution" in data else 0
    rgb = attrs[:, :3]
    if float(np.nanmin(rgb)) < 0:
        rgb = (rgb + 1.0) * 0.5
    rgb = np.clip(np.nan_to_num(rgb, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)
    base = Base(Mesh(vertices, faces, np.rint(rgb * 255.0).astype(np.uint8)), resolution)
    with _base_lock:
        _base_cache[job_id] = base
        while len(_base_cache) > 3:
            _base_cache.popitem(last=False)
    return base


def drop_caches(job_id: str | None = None) -> None:
    with _base_lock:
        if job_id is None:
            _base_cache.clear()
        else:
            _base_cache.pop(job_id, None)
    with _core_lock:
        for key in [k for k in _core_cache if job_id is None or k[0] == job_id]:
            _core_cache.pop(key, None)


def smooth_vertex_normals(vertices: np.ndarray, faces: np.ndarray) -> np.ndarray:
    """Area-weighted smooth normals, matching Blender Shade Smooth."""
    count = len(vertices)
    tri = vertices[faces]
    fn = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]).astype(np.float32, copy=False)
    fn = np.nan_to_num(fn, copy=False)
    normals = np.empty((count, 3), dtype=np.float32)
    for axis in range(3):
        comp = np.bincount(faces[:, 0], weights=fn[:, axis], minlength=count)
        comp += np.bincount(faces[:, 1], weights=fn[:, axis], minlength=count)
        comp += np.bincount(faces[:, 2], weights=fn[:, axis], minlength=count)
        normals[:, axis] = comp
    lengths = np.linalg.norm(normals, axis=1)
    valid = np.isfinite(lengths) & (lengths > 1e-12)
    normals[valid] /= lengths[valid, None]
    normals[~valid] = (0.0, 1.0, 0.0)
    return normals


def face_components(faces: np.ndarray, vertex_count: int) -> tuple[int, np.ndarray]:
    edges = faces[:, [0, 1, 1, 2, 2, 0]].reshape(-1, 2)
    graph = sparse.coo_matrix((np.ones(len(edges), np.int8), (edges[:, 0], edges[:, 1])),
                              shape=(vertex_count, vertex_count))
    count, labels = csgraph.connected_components(graph, directed=False)
    return count, labels[faces[:, 0]]


def select_faces(mesh: Mesh, mask: np.ndarray) -> tuple[Mesh, np.ndarray]:
    """Keep the faces in mask; returns the compacted mesh and the kept vertex indices."""
    kept = mesh.faces[mask]
    used, inverse = np.unique(kept, return_inverse=True)
    return Mesh(mesh.vertices[used], inverse.reshape(-1, 3).astype(np.int32), mesh.colors[used]), used


def remove_debris(mesh: Mesh, fraction: float) -> Mesh:
    if fraction <= 0:
        return mesh
    count, labels = face_components(mesh.faces, len(mesh.vertices))
    if count <= 1:
        return mesh
    sizes = np.bincount(labels, minlength=count)
    keep = sizes >= fraction * sizes.max()
    if keep.all():
        return mesh
    return select_faces(mesh, keep[labels])[0]


def decimate(mesh: Mesh, target: int | None) -> Mesh:
    if not target or target >= len(mesh.faces):
        return mesh
    import open3d as o3d

    source = o3d.geometry.TriangleMesh(
        o3d.utility.Vector3dVector(mesh.vertices.astype(np.float64)),
        o3d.utility.Vector3iVector(mesh.faces.astype(np.int32)),
    )
    reduced = source.simplify_quadric_decimation(int(max(target, 64)))
    reduced.remove_degenerate_triangles()
    reduced.remove_unreferenced_vertices()
    vertices = np.asarray(reduced.vertices, dtype=np.float32)
    faces = np.asarray(reduced.triangles, dtype=np.int32)
    _, nearest = cKDTree(mesh.vertices).query(vertices, workers=-1)
    return Mesh(vertices, faces, mesh.colors[nearest])


# --------------------------------------------------------------------------- parts

PART_PALETTE = ["#8f98a3", "#e8604c", "#5fc4d8", "#e8c24a", "#8f7be0", "#5dd39e", "#e29a62", "#d66ab8", "#c8d86a", "#6aa3e8"]


def _save_parts(job_id: str, labels_full: np.ndarray, names: dict[int, str], vehicle: dict[str, Any] | None = None) -> None:
    np.savez_compressed(job_path(job_id, ".parts.npz"), labels_full=labels_full.astype(np.int16),
                        names=np.array(json.dumps({str(k): v for k, v in names.items()})),
                        vehicle=np.array(json.dumps(vehicle or {}, default=float)))
    drop_caches(job_id)


def stored_vehicle(job_id: str) -> dict[str, Any] | None:
    """Wheel geometry found by the vehicle detector (needed to replace wheels with clean ones). Recomputed if missing."""
    path = job_path(job_id, ".parts.npz")
    if not path.is_file():
        return None
    with np.load(path) as data:
        vehicle = json.loads(str(data["vehicle"])) if "vehicle" in data else {}
        labels, names = data["labels_full"], json.loads(str(data["names"]))
    if vehicle.get("wheels"):
        return vehicle
    import parts_vehicle

    m = load_base(job_id).mesh
    result = parts_vehicle.detect_vehicle(m.vertices, m.faces, m.colors)
    vehicle = _vehicle_summary(result)
    if vehicle["wheels"] and job_id.parts_writable:  # Moon-Pie: the parts file of another job's output is read-only
        _save_parts(job_id, labels, {int(k): v for k, v in names.items()}, vehicle)
    return vehicle


def _vehicle_summary(result: dict[str, Any]) -> dict[str, Any]:
    return {"wheels": {str(label): info for label, info in result["wheels"].items()}, "axes": result["axes"],
            "spokes": result.get("spokes"), "height": result["height"], "ground": result["ground"]}


def describe_full(job_id: str, labels_full: np.ndarray, names: dict[int, str]) -> list[dict[str, Any]]:
    base = load_base(job_id)
    centroids = base.face_centroids
    face_rgb = base.mesh.colors[base.mesh.faces].astype(np.float32).mean(axis=1)
    out = []
    for label in np.unique(labels_full):
        mask = labels_full == label
        pts = centroids[mask]
        out.append({
            "id": int(label), "name": names.get(int(label), f"Part {int(label) + 1}"),
            "share": round(float(mask.mean()), 4),
            "min": pts.min(0).round(4).tolist(), "max": pts.max(0).round(4).tolist(),
            "color": "#%02x%02x%02x" % tuple(int(c) for c in face_rgb[mask].mean(0)),
        })
    return out


def segment_vehicle(job_id: str) -> dict[str, Any]:
    """Wheels, mirrors and windows of a car, detected from the shape and colours of the mesh."""
    import parts_vehicle

    base = load_base(job_id)
    m = base.mesh
    result = parts_vehicle.detect_vehicle(m.vertices, m.faces, m.colors)
    names = {p["id"]: p["name"] for p in result["parts"]}
    wheels = sum(1 for i in names if 1 <= i <= 4)
    if wheels < 2:
        raise ValueError("No wheels were found. This detector expects a car-like vehicle with visible rims; "
                         "use the clustering method or the Cut box tool instead.")
    _save_parts(job_id, result["labels"], names, _vehicle_summary(result))
    return {"parts": describe_full(job_id, result["labels"], names)}


def segment_parts(job_id: str, method: str, count: int, min_fraction: float,
                  w_pos: float, w_norm: float, w_color: float) -> dict[str, Any]:
    """Split a mesh into parts and persist one label per face of the full-resolution mesh."""
    if method == "vehicle":
        return segment_vehicle(job_id)
    import trimesh
    from sklearn.cluster import AgglomerativeClustering
    from skimage.color import rgb2lab

    base = load_base(job_id)
    proxy = decimate(base.mesh, 20000)
    tm = trimesh.Trimesh(proxy.vertices, proxy.faces, process=False)
    face_count = len(proxy.faces)
    centroids = proxy.vertices[proxy.faces].mean(axis=1)
    adjacency = tm.face_adjacency
    comp_count, comp_labels = face_components(proxy.faces, len(proxy.vertices))
    if method == "components":
        labels = comp_labels.copy()
    else:
        span = np.ptp(proxy.vertices, axis=0).max() or 1.0
        face_rgb = proxy.colors[proxy.faces].mean(axis=1) / 255.0
        lab = rgb2lab(face_rgb[None])[0] / 100.0
        features = np.concatenate([(centroids - centroids.mean(0)) / span * 4.0 * w_pos,
                                   tm.face_normals * w_norm, lab * w_color], axis=1)
        graph = sparse.coo_matrix((np.ones(len(adjacency)), (adjacency[:, 0], adjacency[:, 1])),
                                  shape=(face_count, face_count))
        graph = graph + graph.T
        clusters = max(2, int(count))
        labels = AgglomerativeClustering(n_clusters=min(clusters, face_count), connectivity=graph,
                                         linkage="ward").fit_predict(features)
    labels = _merge_small(labels, centroids, adjacency, face_count, min_fraction)
    order = np.argsort(-np.bincount(labels))
    remap = np.zeros(order.max() + 1, dtype=np.int32)
    remap[order] = np.arange(len(order))
    labels = remap[labels].astype(np.int32)
    _, nearest = cKDTree(centroids).query(base.face_centroids, workers=-1)   # carry the proxy labels to every real face
    labels_full = labels[nearest]
    names = {int(i): f"Part {int(i) + 1}" for i in np.unique(labels_full)}
    _save_parts(job_id, labels_full, names)
    return {"parts": describe_full(job_id, labels_full, names)}


def _merge_small(labels, centroids, adjacency, face_count, min_fraction):
    labels = labels.copy()
    for _ in range(8):
        sizes = np.bincount(labels)
        small = np.flatnonzero((sizes > 0) & (sizes < max(1, min_fraction * face_count)))
        if len(small) == 0 or len(small) == (sizes > 0).sum():
            break
        for label in small:
            members = np.flatnonzero(labels == label)
            a, b = adjacency[:, 0], adjacency[:, 1]
            touching = np.concatenate([labels[b[np.isin(a, members)]], labels[a[np.isin(b, members)]]])
            touching = touching[touching != label]
            if len(touching):
                labels[members] = np.bincount(touching).argmax()
            else:
                others = np.flatnonzero(labels != label)
                _, nearest = cKDTree(centroids[others]).query(centroids[members].mean(0))
                labels[members] = labels[others[nearest]]
    return np.unique(labels, return_inverse=True)[1].astype(np.int32)


def describe_parts(labels, centroids, proxy: Mesh, face_count: int) -> list[dict[str, Any]]:
    face_rgb = proxy.colors[proxy.faces].mean(axis=1)
    out = []
    for label in np.unique(labels):
        mask = labels == label
        pts = centroids[mask]
        out.append({
            "id": int(label), "name": f"Part {int(label) + 1}",
            "share": round(float(mask.sum()) / face_count, 4),
            "min": pts.min(0).round(4).tolist(), "max": pts.max(0).round(4).tolist(),
            "color": "#%02x%02x%02x" % tuple(int(c) for c in face_rgb[mask].mean(0)),
        })
    return out


def stored_parts(job_id: str) -> list[dict[str, Any]] | None:
    path = job_path(job_id, ".parts.npz")
    if not path.is_file():
        return None
    with np.load(path) as data:
        if "labels_full" not in data:
            if job_id.parts_writable:          # Moon-Pie: never delete from another job's output directory
                path.unlink()                  # an older proxy-only parts file: drop it, the user can re-run the split
            return None
        names = {int(k): v for k, v in json.loads(str(data["names"])).items()}
        return describe_full(job_id, data["labels_full"], names)


def face_labels(job_id: str, mesh: Mesh, boxes: list[dict[str, Any]]) -> np.ndarray:
    centroids = mesh.vertices[mesh.faces].mean(axis=1)
    labels = np.zeros(len(mesh.faces), dtype=np.int32)
    path = job_path(job_id, ".parts.npz")
    if path.is_file():
        with np.load(path) as data:
            if "labels_full" in data:
                _, nearest = load_base(job_id).face_tree.query(centroids, workers=-1)
                labels = data["labels_full"][nearest].astype(np.int32)
    for box in boxes:
        low, high = np.asarray(box["min"], np.float32), np.asarray(box["max"], np.float32)
        labels[np.all((centroids >= low) & (centroids <= high), axis=1)] = int(box["id"])
    return labels


# --------------------------------------------------------------------------- UV baking

def rasterize_uv(uv: np.ndarray, faces: np.ndarray, size: int) -> tuple[np.ndarray, np.ndarray]:
    """Rasterize triangles in UV space (v up). Returns face id (-1 = empty) and barycentrics per texel."""
    tri = uv[faces].astype(np.float64) * size
    face_id = np.full((size, size), -1, dtype=np.int32)
    bary = np.zeros((size, size, 3), dtype=np.float32)
    low = np.clip(np.floor(tri.min(axis=1)).astype(np.int64), 0, size - 1)
    high = np.clip(np.ceil(tri.max(axis=1)).astype(np.int64), 0, size - 1)
    extent = (high - low).max(axis=1) + 1
    a, b, c = tri[:, 0], tri[:, 1], tri[:, 2]
    denom = (b[:, 1] - c[:, 1]) * (a[:, 0] - c[:, 0]) + (c[:, 0] - b[:, 0]) * (a[:, 1] - c[:, 1])
    usable = np.abs(denom) > 1e-12
    lower = 0
    side = 2
    while lower < extent.max():
        group = np.flatnonzero(usable & (extent > lower) & (extent <= side))
        lower, step = side, max(1, int(4_000_000 // (side * side)))
        side *= 2
        for start in range(0, len(group), step):
            ids = group[start:start + step]
            offsets = np.arange(lower)
            px, py = np.broadcast_arrays(low[ids, 0, None, None] + offsets[None, None, :],
                                         low[ids, 1, None, None] + offsets[None, :, None])
            cx, cy = px + 0.5, py + 0.5
            d = denom[ids, None, None]
            w0 = ((b[ids, 1] - c[ids, 1])[:, None, None] * (cx - c[ids, 0][:, None, None]) +
                  (c[ids, 0] - b[ids, 0])[:, None, None] * (cy - c[ids, 1][:, None, None])) / d
            w1 = ((c[ids, 1] - a[ids, 1])[:, None, None] * (cx - c[ids, 0][:, None, None]) +
                  (a[ids, 0] - c[ids, 0])[:, None, None] * (cy - c[ids, 1][:, None, None])) / d
            w2 = 1.0 - w0 - w1
            eps = 0.02
            inside = (w0 >= -eps) & (w1 >= -eps) & (w2 >= -eps)
            inside &= (px <= high[ids, 0, None, None]) & (py <= high[ids, 1, None, None])
            inside &= (px < size) & (py < size)
            k, y, x = np.nonzero(inside)
            face_id[py[k, y, x], px[k, y, x]] = ids[k]
            bary[py[k, y, x], px[k, y, x]] = np.stack([w0[k, y, x], w1[k, y, x], w2[k, y, x]], axis=1)
    return face_id, bary


def bake_vertex_colors_to_atlas(parts: list[dict[str, Any]], base: Base, size: int) -> bytes:
    """Unwrap every part into one shared atlas and bake the dense mesh's colours into it."""
    import xatlas

    total = sum(len(p["faces"]) for p in parts)
    if total > MAX_BAKE_FACES:
        raise ValueError(f"Texture baking needs {MAX_BAKE_FACES:,} faces or fewer (this mesh has {total:,}). Lower the polygon count first.")
    atlas = xatlas.Atlas()
    for part in parts:
        atlas.add_mesh(np.ascontiguousarray(part["vertices"], np.float32), np.ascontiguousarray(part["faces"], np.uint32))
    pack = xatlas.PackOptions()
    pack.resolution = size
    pack.padding = 3
    pack.bilinear = True
    atlas.generate(pack_options=pack)
    for index, part in enumerate(parts):
        mapping, indices, uvs = atlas.get_mesh(index)
        mapping = np.asarray(mapping, np.int64)
        part["vertices"] = part["vertices"][mapping]
        part["colors"] = part["colors"][mapping]
        if part.get("normals") is not None:
            part["normals"] = part["normals"][mapping]
        part["faces"] = np.asarray(indices, np.int32).reshape(-1, 3)
        part["uv"] = np.ascontiguousarray(uvs, np.float32)
    offsets = np.cumsum([0] + [len(p["vertices"]) for p in parts])
    all_v = np.concatenate([p["vertices"] for p in parts])
    all_uv = np.concatenate([p["uv"] for p in parts])
    all_f = np.concatenate([p["faces"] + offsets[i] for i, p in enumerate(parts)])
    face_id, bary = rasterize_uv(all_uv, all_f, size)
    filled = face_id >= 0
    ys, xs = np.nonzero(filled)
    image = np.zeros((size, size, 3), dtype=np.uint8)
    for start in range(0, len(ys), 2_000_000):
        sl = slice(start, start + 2_000_000)
        tri_v = all_v[all_f[face_id[ys[sl], xs[sl]]]]
        pos = (tri_v * bary[ys[sl], xs[sl]][:, :, None]).sum(axis=1)
        _, nearest = base.tree.query(pos, workers=-1)
        image[ys[sl], xs[sl]] = base.mesh.colors[nearest]
    if filled.any() and not filled.all():
        _, (iy, ix) = ndimage.distance_transform_edt(~filled, return_indices=True)
        image = image[iy, ix]
    buffer = io.BytesIO()
    Image.fromarray(image[::-1]).save(buffer, format="PNG", compress_level=3)
    return buffer.getvalue()


# --------------------------------------------------------------------------- core build

_core_cache: "OrderedDict[tuple, dict[str, Any]]" = OrderedDict()
_core_lock = threading.Lock()


def build_core(job_id: str, opts: dict[str, Any]) -> dict[str, Any]:
    """Cleanup, decimation, parts and optional texture bake. Cached per option set."""
    key_opts = {k: opts.get(k) for k in ("target_faces", "remove_debris", "smooth", "boxes", "texture", "texture_size")}
    # Moon-Pie: the legacy cache was dropped whenever <job>.parts.npz was rewritten or deleted (same process). Parts
    # now come from any segment job's output, so the parts file itself (path, mtime, size) is part of the key.
    parts_file = job_path(job_id, ".parts.npz")
    key_opts["parts_file"] = [str(parts_file), parts_file.stat().st_mtime_ns, parts_file.stat().st_size] if parts_file.is_file() else None
    key = (job_id, hashlib.sha1(json.dumps(key_opts, sort_keys=True, default=str).encode()).hexdigest())
    with _core_lock:
        if key in _core_cache:
            _core_cache.move_to_end(key)
            return _core_cache[key]
    base = load_base(job_id)
    mesh = remove_debris(base.mesh, float(opts.get("remove_debris") or 0))
    mesh = decimate(mesh, opts.get("target_faces"))
    normals = smooth_vertex_normals(mesh.vertices, mesh.faces) if opts.get("smooth") else None
    labels = face_labels(job_id, mesh, opts.get("boxes") or [])
    parts = []
    for label in np.unique(labels):
        sub, used = select_faces(mesh, labels == label)
        parts.append({"id": int(label), "vertices": sub.vertices, "faces": sub.faces, "colors": sub.colors,
                      "normals": normals[used] if normals is not None else None, "uv": None})
    texture = None
    if opts.get("texture") == "baked":
        texture = bake_vertex_colors_to_atlas(parts, base, int(opts.get("texture_size") or 2048))
    core = {"parts": parts, "texture": texture,
            "faces": int(sum(len(p["faces"]) for p in parts)),
            "vertices": int(sum(len(p["vertices"]) for p in parts))}
    with _core_lock:
        _core_cache[key] = core
        while len(_core_cache) > 4:
            _core_cache.popitem(last=False)
    return core


def finalize_parts(core: dict[str, Any], opts: dict[str, Any], export: bool) -> list[dict[str, Any]]:
    """Apply per-part state and (for export) orientation, scale and pivot on copies of the cached parts."""
    state = opts.get("part_state") or {}
    out = []
    for part in core["parts"]:
        info = state.get(str(part["id"])) or {}
        if export and info.get("visible") is False:
            continue
        item = dict(part)
        item["name"] = _safe_name(info.get("name") or f"part_{part['id']}")
        item["color"] = _hex_to_rgba(info["color"]) if export and info.get("color") else None
        out.append(item)
    if not out:
        raise ValueError("Every part is hidden; nothing to export")
    if export:
        _transform(out, opts)
    return out


def _safe_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", str(name)).strip("_")[:48] or "part"


def _hex_to_rgba(value: str) -> list[float]:
    value = value.lstrip("#")
    return [int(value[i:i + 2], 16) / 255.0 for i in (0, 2, 4)] + [1.0]


def _transform(parts: list[dict[str, Any]], opts: dict[str, Any]) -> None:
    up = opts.get("up_axis", "Y")
    rotate = up == "Z" and opts.get("format") in {"obj", "ply", "stl"}
    matrix = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], dtype=np.float32)
    axis = 2 if rotate else 1
    pts = np.concatenate([p["vertices"] @ matrix if rotate else p["vertices"] for p in parts])
    low, high = pts.min(0), pts.max(0)
    scale = 1.0
    height = float(opts.get("height") or 0)
    if height > 0 and high[axis] > low[axis]:
        scale = height / float(high[axis] - low[axis])
    pivot = opts.get("pivot", "keep")
    shift = np.zeros(3, np.float32)
    if pivot == "center":
        shift = -(low + high) / 2.0
    elif pivot == "bottom":
        shift = -(low + high) / 2.0
        shift[axis] = -low[axis]
    for part in parts:
        v = part["vertices"] @ matrix if rotate else part["vertices"]
        part["vertices"] = ((v + shift) * scale).astype(np.float32)
        if rotate and part.get("normals") is not None:
            part["normals"] = (part["normals"] @ matrix).astype(np.float32)


# --------------------------------------------------------------------------- writers

def build_gltf(parts: list[dict[str, Any]], texture: bytes | None, external: bool = False,
               title: str = "asset", pbr_maps: dict[str, Any] | None = None) -> tuple[dict[str, Any], bytes, bytes | None]:
    """pbr_maps = {"base": png, "mr": png | None, "double_sided": bool} shares TRELLIS.2's baked PBR textures between
    parts; their UVs are already in glTF convention."""
    blob = bytearray()
    views: list[dict[str, Any]] = []
    accessors: list[dict[str, Any]] = []
    materials, meshes, nodes = [], [], []

    def add_view(data: bytes, target: int | None = None) -> int:
        blob.extend(b"\0" * ((-len(blob)) % 4))
        view = {"buffer": 0, "byteOffset": len(blob), "byteLength": len(data)}
        if target:
            view["target"] = target
        blob.extend(data)
        views.append(view)
        return len(views) - 1

    def add_accessor(array: np.ndarray, kind: str, component: int, target: int, normalized: bool = False) -> int:
        entry = {"bufferView": add_view(array.tobytes(), target), "componentType": component,
                 "count": int(len(array)), "type": kind}
        if normalized:
            entry["normalized"] = True
        if kind == "VEC3" and component == 5126 and target == 34962 and array.shape[1] == 3:
            entry["min"], entry["max"] = array.min(0).tolist(), array.max(0).tolist()
        accessors.append(entry)
        return len(accessors) - 1

    for index, part in enumerate(parts):
        attributes = {"POSITION": add_accessor(np.ascontiguousarray(part["vertices"], np.float32), "VEC3", 5126, 34962)}
        if part.get("normals") is not None:
            attributes["NORMAL"] = add_accessor(np.ascontiguousarray(part["normals"], np.float32), "VEC3", 5126, 34962)
        has_maps = texture is not None or pbr_maps is not None
        textured = has_maps and part.get("uv") is not None and part.get("color") is None
        if textured:
            if pbr_maps is not None:
                glb_uv = part["uv"]
            else:
                glb_uv = np.stack([part["uv"][:, 0], 1.0 - part["uv"][:, 1]], axis=1)  # glTF's V axis points down
            attributes["TEXCOORD_0"] = add_accessor(np.ascontiguousarray(glb_uv, np.float32), "VEC2", 5126, 34962)
        elif part.get("color") is None and part.get("colors") is not None:
            attributes["COLOR_0"] = add_accessor(np.ascontiguousarray(part["colors"], np.uint8), "VEC3", 5121, 34962, True)
        indices = add_accessor(np.ascontiguousarray(part["faces"], np.uint32).reshape(-1), "SCALAR", 5125, 34963)
        if pbr_maps is not None and textured:
            pbr: dict[str, Any] = {"metallicFactor": 1.0, "roughnessFactor": 1.0, "baseColorTexture": {"index": 0}}
            if pbr_maps.get("mr"):
                pbr["metallicRoughnessTexture"] = {"index": 1}
        else:
            pbr = {"metallicFactor": float(part.get("metallic", 0.0)), "roughnessFactor": float(part.get("roughness", 0.85))}
            if textured:
                pbr["baseColorTexture"] = {"index": 0}
            elif part.get("color") is not None:
                pbr["baseColorFactor"] = [float(c) for c in part["color"]]
        material = {"name": f"{part['name']}_mat", "pbrMetallicRoughness": pbr}
        if pbr_maps is not None and pbr_maps.get("double_sided"):
            material["doubleSided"] = True
        materials.append(material)
        meshes.append({"name": part["name"], "primitives": [{"attributes": attributes, "indices": indices, "material": index}]})
        nodes.append({"name": part["name"], "mesh": index, "extras": {"partId": int(part["id"])}})

    document: dict[str, Any] = {
        "asset": {"version": "2.0", "generator": "Max AI TRELLIS Studio"},
        "scene": 0, "scenes": [{"name": title, "nodes": list(range(len(nodes)))}],
        "nodes": nodes, "meshes": meshes, "materials": materials,
        "accessors": accessors, "bufferViews": views,
    }
    image_bytes = None
    if pbr_maps is not None:
        document["samplers"] = [{"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071}]
        images = [{"bufferView": add_view(pbr_maps["base"]), "mimeType": "image/png"}]
        document["textures"] = [{"sampler": 0, "source": 0}]
        if pbr_maps.get("mr"):
            images.append({"bufferView": add_view(pbr_maps["mr"]), "mimeType": "image/png"})
            document["textures"].append({"sampler": 0, "source": 1})
        document["images"] = images
    elif texture is not None and any(p.get("uv") is not None and p.get("color") is None for p in parts):
        document["samplers"] = [{"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071}]
        document["textures"] = [{"sampler": 0, "source": 0}]
        if external:
            document["images"] = [{"uri": "texture.png"}]
            image_bytes = texture
        else:
            document["images"] = [{"bufferView": add_view(texture), "mimeType": "image/png"}]
    blob.extend(b"\0" * ((-len(blob)) % 4))
    document["buffers"] = [{"byteLength": len(blob), **({"uri": "scene.bin"} if external else {})}]
    return document, bytes(blob), image_bytes


def write_glb(parts, texture, title="asset", pbr_maps=None) -> bytes:
    document, blob, _ = build_gltf(parts, texture, False, title, pbr_maps)
    js = json.dumps(document, separators=(",", ":")).encode()
    js += b" " * ((-len(js)) % 4)
    total = 12 + 8 + len(js) + 8 + len(blob)
    return b"".join([struct.pack("<4sII", b"glTF", 2, total), struct.pack("<I4s", len(js), b"JSON"), js,
                     struct.pack("<I4s", len(blob), b"BIN\0"), blob])


def write_gltf_zip(parts, texture, title="asset") -> bytes:
    document, blob, image = build_gltf(parts, texture, True, title)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(f"{title}.gltf", json.dumps(document, indent=1))
        archive.writestr("scene.bin", blob)
        if image:
            archive.writestr("texture.png", image)
    return buffer.getvalue()


def write_obj_zip(parts, texture, title="asset") -> bytes:
    lines = [f"# Max AI TRELLIS Studio export: {title}", f"mtllib {title}.mtl"]
    mtl: list[str] = []
    v_off = vt_off = vn_off = 1
    for part in parts:
        textured = texture is not None and part.get("uv") is not None and part.get("color") is None
        verts, faces = part["vertices"], part["faces"]
        colored = part.get("color") is None
        if colored:
            rgb = part["colors"].astype(np.float32) / 255.0
            data = np.concatenate([verts, rgb], axis=1)
            lines.append(f"o {part['name']}")
            lines.extend("v %.5f %.5f %.5f %.3f %.3f %.3f" % tuple(row) for row in data)
        else:
            lines.append(f"o {part['name']}")
            lines.extend("v %.5f %.5f %.5f" % tuple(row) for row in verts)
        if textured:
            lines.extend("vt %.5f %.5f" % tuple(row) for row in part["uv"])
        has_n = part.get("normals") is not None
        if has_n:
            lines.extend("vn %.4f %.4f %.4f" % tuple(row) for row in part["normals"])
        lines.append(f"usemtl {part['name']}_mat")
        for tri in faces + 0:
            a, b, c = (int(i) for i in tri)
            if textured and has_n:
                lines.append(f"f {a+v_off}/{a+vt_off}/{a+vn_off} {b+v_off}/{b+vt_off}/{b+vn_off} {c+v_off}/{c+vt_off}/{c+vn_off}")
            elif textured:
                lines.append(f"f {a+v_off}/{a+vt_off} {b+v_off}/{b+vt_off} {c+v_off}/{c+vt_off}")
            elif has_n:
                lines.append(f"f {a+v_off}//{a+vn_off} {b+v_off}//{b+vn_off} {c+v_off}//{c+vn_off}")
            else:
                lines.append(f"f {a+v_off} {b+v_off} {c+v_off}")
        mtl.append(f"newmtl {part['name']}_mat\nKd {'1 1 1' if textured or colored else ' '.join('%.4f' % x for x in part['color'][:3])}\nKa 0 0 0\nKs 0 0 0")
        if textured:
            mtl[-1] += "\nmap_Kd texture.png"
        v_off += len(verts)
        vt_off += len(part["uv"]) if textured else 0
        vn_off += len(part["normals"]) if has_n else 0
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(f"{title}.obj", "\n".join(lines) + "\n")
        archive.writestr(f"{title}.mtl", "\n".join(mtl) + "\n")
        if texture:
            archive.writestr("texture.png", texture)
    return buffer.getvalue()


def _merged(parts):
    import trimesh

    offset, vertices, faces, colors = 0, [], [], []
    for part in parts:
        vertices.append(part["vertices"])
        faces.append(part["faces"] + offset)
        colors.append(np.concatenate([part["colors"], np.full((len(part["colors"]), 1), 255, np.uint8)], axis=1))
        offset += len(part["vertices"])
    return trimesh.Trimesh(np.concatenate(vertices), np.concatenate(faces),
                           vertex_colors=np.concatenate(colors), process=False)


def write_usdz(parts, texture, title="asset") -> bytes:
    from pxr import Gf, Sdf, UsdGeom, UsdShade, Usd, UsdUtils, Vt

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        stage = Usd.Stage.CreateNew(str(root / "scene.usdc"))
        UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.y)
        UsdGeom.SetStageMetersPerUnit(stage, 1.0)
        UsdGeom.Xform.Define(stage, "/Asset")
        stage.SetDefaultPrim(stage.GetPrimAtPath("/Asset"))
        if texture:
            (root / "texture.png").write_bytes(texture)
        for part in parts:
            name = re.sub(r"[^A-Za-z0-9_]", "_", part["name"]) or "part"
            if name[0].isdigit():
                name = "p_" + name
            mesh = UsdGeom.Mesh.Define(stage, f"/Asset/{name}")
            mesh.CreatePointsAttr(Vt.Vec3fArray.FromNumpy(part["vertices"].astype(np.float32)))
            mesh.CreateFaceVertexCountsAttr(Vt.IntArray([3] * len(part["faces"])))
            mesh.CreateFaceVertexIndicesAttr(Vt.IntArray.FromNumpy(part["faces"].astype(np.int32).reshape(-1)))
            mesh.CreateSubdivisionSchemeAttr("none")
            if part.get("normals") is not None:
                mesh.CreateNormalsAttr(Vt.Vec3fArray.FromNumpy(part["normals"].astype(np.float32)))
                mesh.SetNormalsInterpolation(UsdGeom.Tokens.vertex)
            material = UsdShade.Material.Define(stage, f"/Asset/Materials/{name}")
            shader = UsdShade.Shader.Define(stage, f"/Asset/Materials/{name}/Surface")
            shader.CreateIdAttr("UsdPreviewSurface")
            shader.CreateInput("roughness", Sdf.ValueTypeNames.Float).Set(0.85)
            shader.CreateInput("metallic", Sdf.ValueTypeNames.Float).Set(0.0)
            color_input = shader.CreateInput("diffuseColor", Sdf.ValueTypeNames.Color3f)
            if part.get("color") is not None:
                color_input.Set(Gf.Vec3f(*part["color"][:3]))
            elif texture is not None and part.get("uv") is not None:
                st = UsdGeom.PrimvarsAPI(mesh).CreatePrimvar("st", Sdf.ValueTypeNames.TexCoord2fArray, UsdGeom.Tokens.vertex)
                st.Set(Vt.Vec2fArray.FromNumpy(part["uv"].astype(np.float32)))
                reader = UsdShade.Shader.Define(stage, f"/Asset/Materials/{name}/st")
                reader.CreateIdAttr("UsdPrimvarReader_float2")
                reader.CreateInput("varname", Sdf.ValueTypeNames.Token).Set("st")
                tex = UsdShade.Shader.Define(stage, f"/Asset/Materials/{name}/tex")
                tex.CreateIdAttr("UsdUVTexture")
                tex.CreateInput("file", Sdf.ValueTypeNames.Asset).Set("texture.png")
                tex.CreateInput("st", Sdf.ValueTypeNames.Float2).ConnectToSource(reader.ConnectableAPI(), "result")
                tex.CreateOutput("rgb", Sdf.ValueTypeNames.Float3)
                color_input.ConnectToSource(tex.ConnectableAPI(), "rgb")
            else:
                colors = mesh.CreateDisplayColorPrimvar(UsdGeom.Tokens.vertex)
                colors.Set(Vt.Vec3fArray.FromNumpy(part["colors"].astype(np.float32) / 255.0))
                reader = UsdShade.Shader.Define(stage, f"/Asset/Materials/{name}/color")
                reader.CreateIdAttr("UsdPrimvarReader_float3")
                reader.CreateInput("varname", Sdf.ValueTypeNames.Token).Set("displayColor")
                reader.CreateOutput("result", Sdf.ValueTypeNames.Float3)
                color_input.ConnectToSource(reader.ConnectableAPI(), "result")
            material.CreateSurfaceOutput().ConnectToSource(shader.ConnectableAPI(), "surface")
            UsdShade.MaterialBindingAPI.Apply(mesh.GetPrim()).Bind(material)
        stage.GetRootLayer().Save()
        target = root / "asset.usdz"
        UsdUtils.CreateNewUsdzPackage(Sdf.AssetPath(str(root / "scene.usdc")), str(target))
        return target.read_bytes()


def blender_binary() -> Path | None:
    for pattern in (str(TOOLS_DIR / "blender*" / "blender"), str(TOOLS_DIR / "blender")):
        hits = sorted(glob.glob(pattern))
        if hits and os.access(hits[-1], os.X_OK):
            return Path(hits[-1])
    return None


def convert_with_blender(glb: bytes, fmt: str) -> bytes:
    binary = blender_binary()
    if binary is None:
        raise RuntimeError("Blender is not installed on the server")
    script = Path(__file__).with_name("blender_convert.py")
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "in.glb"
        out_dir = Path(tmp) / "out"
        out_dir.mkdir()
        target = out_dir / f"model.{fmt}"
        source.write_bytes(glb)
        result = subprocess.run([str(binary), "-b", "--factory-startup", "--python", str(script), "--",
                                 str(source), str(target), fmt],
                                capture_output=True, text=True, timeout=900,
                                env={k: v for k, v in os.environ.items() if k != "MOONPIE_WORKER_TOKEN"})
        if not target.is_file():
            raise RuntimeError("Blender conversion failed: " + (result.stderr or result.stdout)[-400:])
        if fmt == "obj":   # the OBJ comes with its MTL and textures: ship them together
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
                for path in sorted(out_dir.rglob("*")):
                    if path.is_file():
                        archive.write(path, path.relative_to(out_dir).as_posix())
            return buffer.getvalue()
        return target.read_bytes()


# --------------------------------------------------------------------------- public entry points

def pbr_bake_request(opts: dict[str, Any], max_size: int = 4096) -> tuple[int, int]:
    """Moon-Pie: the (target_faces, texture_size) the legacy PBR_HOOK was called with for these options."""
    return max(1000, int(opts.get("target_faces") or 500_000)), min(int(opts.get("texture_size") or 2048), max_size)


def pbr_glb(job_id: str, opts: dict[str, Any], max_size: int = 4096) -> bytes:
    # Moon-Pie: studio_api's PBR_HOOK (lease a GPU, POST /bake, read the cached GLB) is the parent's job now; the
    # GLB baked by the GPU worker's `bake` op for pbr_bake_request(opts, max_size) arrives as a path.
    if job_id.pbr_glb is None:
        raise RuntimeError("PBR baking is not available")
    return job_id.pbr_glb.read_bytes()


def glb_stats(data: bytes) -> dict[str, int]:
    length = struct.unpack_from("<I", data, 12)[0]
    document = json.loads(data[20:20 + length])
    faces = vertices = 0
    for mesh in document.get("meshes", []):
        for primitive in mesh["primitives"]:
            vertices += document["accessors"][primitive["attributes"]["POSITION"]]["count"]
            faces += document["accessors"][primitive["indices"]]["count"] // 3 if "indices" in primitive else 0
    return {"faces": faces, "vertices": vertices}


def _read_glb(data: bytes) -> tuple[dict[str, Any], bytes]:
    length = struct.unpack_from("<I", data, 12)[0]
    return json.loads(data[20:20 + length]), data[20 + length + 8:]


def _accessor(document: dict[str, Any], blob: bytes, index: int) -> np.ndarray:
    entry = document["accessors"][index]
    view = document["bufferViews"][entry["bufferView"]]
    dtype = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}[entry["componentType"]]
    width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[entry["type"]]
    array = np.frombuffer(blob, dtype=dtype, count=entry["count"] * width,
                          offset=view.get("byteOffset", 0) + entry.get("byteOffset", 0))
    return array.reshape(-1, width) if width > 1 else array


def _has_parts(job_id: str, opts: dict[str, Any]) -> bool:
    path = job_path(job_id, ".parts.npz")
    return bool(opts.get("boxes")) or path.is_file()


def split_pbr_glb(job_id: str, glb: bytes, opts: dict[str, Any], export: bool) -> tuple[bytes, int]:
    """Split TRELLIS.2's baked single-mesh PBR GLB into parts that share its textures.

    Face labels come from the full-resolution part labels (and any cut boxes), looked up by face position, so wheels, mirrors
    and windows stay separate objects with the original PBR materials. Returns the new GLB and the part count."""
    document, blob = _read_glb(glb)
    primitive = document["meshes"][0]["primitives"][0]
    positions = _accessor(document, blob, primitive["attributes"]["POSITION"]).astype(np.float32)
    faces = _accessor(document, blob, primitive["indices"]).reshape(-1, 3).astype(np.int32)
    normals = _accessor(document, blob, primitive["attributes"]["NORMAL"]).astype(np.float32) if "NORMAL" in primitive["attributes"] else None
    uvs = _accessor(document, blob, primitive["attributes"]["TEXCOORD_0"]).astype(np.float32)
    material = document["materials"][primitive.get("material", 0)]
    pbr = material["pbrMetallicRoughness"]

    def image_bytes(texture: dict[str, Any] | None) -> bytes | None:
        if not texture:
            return None
        view = document["bufferViews"][document["images"][document["textures"][texture["index"]]["source"]]["bufferView"]]
        return blob[view.get("byteOffset", 0): view.get("byteOffset", 0) + view["byteLength"]]

    maps = {"base": image_bytes(pbr.get("baseColorTexture")), "mr": image_bytes(pbr.get("metallicRoughnessTexture")),
            "double_sided": bool(material.get("doubleSided"))}
    labels = face_labels(job_id, Mesh(positions, faces, np.zeros((len(positions), 3), np.uint8)), opts.get("boxes") or [])
    state = opts.get("part_state") or {}
    replacements: list[dict[str, Any]] = []
    replaced: set[int] = {8} if opts.get("remove_wipers") else set()          # label 8 = windscreen wipers
    if opts.get("clean_wheels"):
        import components

        vehicle = stored_vehicle(job_id)
        if vehicle and vehicle.get("wheels"):
            for label_text, wheel in vehicle["wheels"].items():
                label = int(label_text)
                replaced.add(label)
                for part, offset in zip(components.build_wheel(wheel, vehicle["axes"], vehicle.get("spokes"),
                                                               opts.get("wheel_style") or "auto"), (20, 30)):
                    part["id"] = offset + label
                    part["name"] = f"Wheel {label} {part['name']}"
                    replacements.append(part)
    parts = []
    for label in np.unique(labels):
        if int(label) in replaced:
            continue
        info = state.get(str(int(label))) or {}
        if export and info.get("visible") is False:
            continue
        kept = faces[labels == label]
        used, inverse = np.unique(kept, return_inverse=True)
        parts.append({"id": int(label), "name": _safe_name(info.get("name") or f"part_{int(label)}"),
                      "vertices": positions[used], "faces": inverse.reshape(-1, 3).astype(np.int32),
                      "normals": normals[used] if normals is not None else None, "uv": uvs[used], "colors": None,
                      "color": _hex_to_rgba(info["color"]) if export and info.get("color") else None})
    for part in replacements:
        info = state.get(str(part["id"])) or {}
        if export and info.get("visible") is False:
            continue
        part["name"] = _safe_name(info.get("name") or part["name"])
        if export and info.get("color"):
            part["color"], part["colors"] = _hex_to_rgba(info["color"]), None
        parts.append(part)
    if not parts:
        raise ValueError("Every part is hidden; nothing to export")
    if export:
        _transform(parts, opts)
    return write_glb(parts, None, "preview", pbr_maps=maps), len(parts)


def build_preview(job_id: str, opts: dict[str, Any]) -> tuple[bytes, dict[str, Any]]:
    if opts.get("texture") == "pbr":
        data = pbr_glb(job_id, opts, max_size=2048)
        parts = 1
        if _has_parts(job_id, opts):
            data, parts = split_pbr_glb(job_id, data, opts, export=False)
        return data, {**glb_stats(data), "parts": parts, "textured": True,
                      "source_faces": int(len(load_base(job_id).mesh.faces))}
    core = build_core(job_id, opts)
    parts = finalize_parts(core, opts, export=False)
    return write_glb(parts, core["texture"], "preview"), {
        "faces": core["faces"], "vertices": core["vertices"], "parts": len(parts), "textured": core["texture"] is not None,
        "source_faces": int(len(load_base(job_id).mesh.faces)),
    }


def export_asset(job_id: str, fmt: str, opts: dict[str, Any]) -> tuple[bytes, str, str]:
    if fmt not in FORMATS:
        raise ValueError("Unsupported export format")
    mime, extension = FORMATS[fmt]
    stem = job_id.stem or f"trellis-{Path(job_id).name[:8]}"  # Moon-Pie: was f"trellis-{job_id[:8]}"
    if fmt == "npz":
        return job_path(job_id, ".npz").read_bytes(), f"{stem}.npz", mime
    if fmt == "gaussian":
        path = job_path(job_id, ".gaussian.ply")
        if not path.is_file():
            raise FileNotFoundError("This job was generated without a Gaussian splat")
        return path.read_bytes(), f"{stem}-gaussian.ply", mime
    opts = {**opts, "format": fmt}
    if opts.get("texture") == "pbr":
        if fmt not in {"glb", "fbx", "blend", "obj", "usdz", "stl"}:
            raise ValueError("PBR textures export as GLB, FBX, Blender, OBJ, USDZ or STL.")
        glb = pbr_glb(job_id, opts)
        state = opts.get("part_state") or {}
        edited = _has_parts(job_id, opts) or float(opts.get("height") or 0) > 0 or opts.get("pivot", "keep") != "keep" \
            or any(s.get("color") or s.get("visible") is False for s in state.values())
        if edited:
            glb, _ = split_pbr_glb(job_id, glb, opts, export=True)
        return (glb if fmt == "glb" else convert_with_blender(glb, fmt)), f"{stem}.{extension}", mime
    core = build_core(job_id, opts)
    parts = finalize_parts(core, opts, export=True)
    texture = core["texture"]
    if fmt == "glb":
        data = write_glb(parts, texture, stem)
    elif fmt == "gltf":
        data = write_gltf_zip(parts, texture, stem)
    elif fmt == "obj":
        data = write_obj_zip(parts, texture, stem)
        if texture is None:  # plain vertex-coloured OBJ is single-file friendlier
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                data = archive.read(f"{stem}.obj")
            mime, extension = "text/plain", "obj"
    elif fmt == "stl":
        data = _merged(parts).export(file_type="stl")
    elif fmt == "ply":
        data = _merged(parts).export(file_type="ply")
    elif fmt == "usdz":
        data = write_usdz(parts, texture, stem)
    else:  # fbx, blend
        data = convert_with_blender(write_glb(parts, texture, stem), fmt)
    return data, f"{stem}.{extension}", mime
