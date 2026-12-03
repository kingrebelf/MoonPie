"""TRELLIS.2 runtime pieces shared by the GPU worker (worker.py, env trellis2) and the Pixal3D one-shot job
(pixal_job.py, env pixal3d). Ported unchanged from ai3d/studio/services/worker_trellis2.py; only `save_mesh` takes
the output directory as a parameter instead of writing OUTPUT_DIR/<job_id>.npz.

Importing this module is cheap (no torch); every function imports what it needs.

Licence hygiene: BiRefNet (MIT) removes backgrounds instead of RMBG-2.0 and an own UV rasterizer replaces nvdiffrast,
so every component is permissively licensed.
"""
from __future__ import annotations

import logging
import os
from pathlib import Path

AABB = [[-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]]
BASE_MESH_FACES = 2_000_000
MESH_FILE = "mesh.npz"            # legacy: <job_id>.npz
VOXEL_FILE = "voxels.t2vox.pt"    # legacy: <job_id>.t2vox.pt

log = logging.getLogger("moonpie.worker.3d")


def load_o_voxel_without_postprocess() -> None:
    """o_voxel's __init__ imports a module that needs nvdiffrast (non-commercial licence). The model code only needs
    the convert/io/rasterize/serialize submodules, so register the package without running its __init__."""
    import importlib
    import importlib.util
    import sys
    import types

    if "o_voxel" in sys.modules:
        return
    spec = importlib.util.find_spec("o_voxel")
    package = types.ModuleType("o_voxel")
    package.__path__ = list(spec.submodule_search_locations)
    sys.modules["o_voxel"] = package
    try:
        for name in ("convert", "io", "rasterize", "serialize"):
            setattr(package, name, importlib.import_module(f"o_voxel.{name}"))
    except BaseException:
        sys.modules.pop("o_voxel", None)
        raise


def patch_sparse_conv_for_volta() -> None:
    """FlexGEMM's Triton sparse-conv kernels crash the Triton compiler on V100 (compute capability 7.0).
    Route submanifold convolution through FlexGEMM's plain-PyTorch explicit-GEMM path, processed in chunks
    so the im2col matrix stays small."""
    import torch
    import flex_gemm.ops.spconv as spconv
    import flex_gemm.ops.spconv.submanifold_conv3d as submanifold
    import trellis2.modules.sparse.conv.config as conv_config

    conv_config.FLEX_GEMM_ALGO = "explicit_gemm"
    if getattr(submanifold.SubMConv3dFunction, "_moonpie_volta_patch", False):
        return  # a second load() in the same process must not wrap the wrapper
    original = submanifold.SubMConv3dFunction._sparse_submanifold_conv_forward

    def forward(feats, neighbor_cache, weight, bias=None):
        if spconv.ALGORITHM != "explicit_gemm":
            return original(feats, neighbor_cache, weight, bias)
        count = feats.shape[0]
        out_channels, kw, kh, kd, in_channels = weight.shape
        taps = kd * kh * kw
        matrix = weight.reshape(out_channels, taps * in_channels).transpose(0, 1)
        neighbor_map = neighbor_cache["neighbor_map"]
        output = torch.empty((count, out_channels), device=feats.device, dtype=feats.dtype)
        step = max(1, 300_000_000 // (taps * in_channels))
        for start in range(0, count, step):
            rows = neighbor_map[start:start + step].reshape(-1)
            valid = rows != 0xFFFFFFFF
            n = rows.shape[0] // taps
            im2col = torch.zeros((n * taps, in_channels), device=feats.device, dtype=feats.dtype)
            im2col[valid] = feats[rows.long()[valid]]
            im2col = im2col.view(n, taps * in_channels)
            output[start:start + n] = torch.addmm(bias, im2col, matrix) if bias is not None else torch.mm(im2col, matrix)
        return output

    submanifold.SubMConv3dFunction._sparse_submanifold_conv_forward = staticmethod(forward)
    submanifold.SubMConv3dFunction._moonpie_volta_patch = True


_cudart = None


def clear_cuda_error() -> None:
    """Reads back (and so clears) CUDA's last-error state. CuMesh throws on a failed cudaMalloc
    without reading it, which makes the next CUDA call in this process fail with that error."""
    global _cudart
    try:
        import torch
        if _cudart is None:
            import ctypes
            import glob
            lib = glob.glob(os.path.join(os.path.dirname(torch.__file__), "..", "nvidia", "cuda_runtime", "lib", "libcudart.so*"))
            _cudart = ctypes.CDLL(lib[0] if lib else "libcudart.so")
        code = _cudart.cudaGetLastError()
        if code:
            log.info("cleared a stale CUDA error (code %d)", code)
    except Exception:
        log.exception("Could not clear the CUDA error state")


def save_mesh(out_dir: Path, mesh) -> int:
    """Write the Studio base mesh (Y-up, vertex colours sampled from the PBR voxels) and the voxel data for baking."""
    import numpy as np
    import torch
    from flex_gemm.ops.grid_sample import grid_sample_3d

    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    layout = mesh.layout
    attrs = mesh.attrs.float()
    coords = mesh.coords
    voxel = float(mesh.voxel_size) if not hasattr(mesh.voxel_size, "__len__") else float(mesh.voxel_size[0])
    grid = int(round(1.0 / voxel))
    full_vertices, full_faces = mesh.vertices.detach(), mesh.faces.detach()
    vertices, faces_t = full_vertices.float().cuda(), full_faces.cuda()
    if faces_t.shape[0] > BASE_MESH_FACES:
        # TRELLIS.2 can emit 10M+ faces; keep the Studio's editable base mesh manageable (the PBR bake uses the full data).
        import cumesh

        reducer = cumesh.CuMesh()
        reducer.init(vertices, faces_t)
        reducer.simplify(BASE_MESH_FACES, verbose=False)
        vertices, faces_t = reducer.read()
        vertices = vertices.float().cuda()
    sampled = grid_sample_3d(
        attrs.cuda(), torch.cat([torch.zeros_like(coords[:, :1]), coords], dim=-1).cuda(),
        shape=torch.Size([1, attrs.shape[1], grid, grid, grid]),
        grid=((vertices - torch.tensor(AABB[0], device="cuda")) / voxel).reshape(1, -1, 3), mode="trilinear",
    ).float().cpu().numpy().reshape(-1, attrs.shape[1])  # grid_sample_3d returns (1, N, C)
    colors = np.clip(sampled[:, layout["base_color"]], 0.0, 1.0)
    vertex_attrs = np.concatenate([colors, sampled[:, 3:6]], axis=1).astype(np.float32)
    v = vertices.detach().float().cpu().numpy()
    v = np.stack([v[:, 0], v[:, 2], -v[:, 1]], axis=1).astype(np.float32)  # Z-up -> Y-up
    faces = faces_t.detach().cpu().numpy().astype(np.int32)
    temp = out_dir / ".mesh.tmp.npz"
    np.savez_compressed(temp, vertices=v, faces=faces, vertex_attrs=vertex_attrs, resolution=np.array(grid, dtype=np.int32))
    temp.replace(out_dir / MESH_FILE)
    temp_vox = out_dir / ".voxels.tmp.pt"
    torch.save({"vertices": full_vertices.cpu(), "faces": full_faces.cpu(), "coords": coords.cpu(),
                "attrs": attrs.half().cpu(), "layout": layout, "voxel_size": voxel, "grid": grid},
               temp_vox)
    temp_vox.replace(out_dir / VOXEL_FILE)
    return int(len(faces))
