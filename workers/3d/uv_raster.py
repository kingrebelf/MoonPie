"""Torch UV-space triangle rasterizer. Replaces nvdiffrast (NVIDIA non-commercial licence) for texture baking."""
from __future__ import annotations

import torch


@torch.no_grad()
def rasterize_uv(uv: torch.Tensor, faces: torch.Tensor, size: int) -> tuple[torch.Tensor, torch.Tensor]:
    """Rasterize triangles given image-space UVs in [0, 1] (row 0 = top).

    Returns (face_id, bary): face_id (size, size) int32 with -1 for empty texels and
    bary (size, size, 3) float32 barycentric weights of the winning triangle.
    """
    device = uv.device
    tri = uv[faces.long()].float() * size                    # (F, 3, 2)
    face_id = torch.full((size * size,), -1, dtype=torch.int32, device=device)
    bary = torch.zeros((size * size, 3), dtype=torch.float32, device=device)
    low = tri.min(dim=1).values.floor().clamp(0, size - 1).long()
    high = tri.max(dim=1).values.ceil().clamp(0, size - 1).long()
    extent = (high - low).max(dim=1).values + 1
    a, b, c = tri[:, 0], tri[:, 1], tri[:, 2]
    denom = (b[:, 1] - c[:, 1]) * (a[:, 0] - c[:, 0]) + (c[:, 0] - b[:, 0]) * (a[:, 1] - c[:, 1])
    usable = denom.abs() > 1e-12
    lower, side = 0, 2
    largest = int(extent.max().item()) if len(extent) else 0
    while lower < largest:
        group = torch.nonzero(usable & (extent > lower) & (extent <= side)).squeeze(1)
        current, side = side, side * 2
        step = max(1, 6_000_000 // (current * current))
        lower_bound, lower = lower, current
        for start in range(0, len(group), step):
            ids = group[start:start + step]
            offsets = torch.arange(current, device=device)
            px = low[ids, 0, None, None] + offsets[None, None, :]
            py = low[ids, 1, None, None] + offsets[None, :, None]
            px, py = torch.broadcast_tensors(px, py)
            cx, cy = px + 0.5, py + 0.5
            d = denom[ids, None, None]
            aa, bb, cc = a[ids, :, None, None], b[ids, :, None, None], c[ids, :, None, None]
            w0 = ((bb[:, 1] - cc[:, 1]) * (cx - cc[:, 0]) + (cc[:, 0] - bb[:, 0]) * (cy - cc[:, 1])) / d
            w1 = ((cc[:, 1] - aa[:, 1]) * (cx - cc[:, 0]) + (aa[:, 0] - cc[:, 0]) * (cy - cc[:, 1])) / d
            w2 = 1.0 - w0 - w1
            eps = 0.02
            inside = (w0 >= -eps) & (w1 >= -eps) & (w2 >= -eps)
            inside &= (px <= high[ids, 0, None, None]) & (py <= high[ids, 1, None, None]) & (px < size) & (py < size)
            k, y, x = torch.nonzero(inside, as_tuple=True)
            flat = py[k, y, x] * size + px[k, y, x]
            face_id[flat] = ids[k].int()
            bary[flat] = torch.stack([w0[k, y, x], w1[k, y, x], w2[k, y, x]], dim=1)
    return face_id.view(size, size), bary.view(size, size, 3)
