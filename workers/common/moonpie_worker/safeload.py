"""Loading cached worker files without unpickling arbitrary objects (SEC-33).

Workers keep prepared material between jobs under `outputs/` (avatar looks, 3D voxel data). A full pickle load of such
a file runs whatever the file names, so a second bug that lets someone write into `outputs/` would become code
execution in the worker. These helpers read only plain data:

- `load_array_pickle`: a legacy pickle that may hold only numpy arrays, dtypes and the builtin containers;
- `torch_load_weights`: `torch.load(weights_only=True)`, with an explicit allow-list for anything beyond tensors;
- `save_blend` / `load_blend`: the avatar look's blend data as `.npz` (no pickle at all), reading an old `blend.pkl`
  through `load_array_pickle` when that is all a look has.
"""
from __future__ import annotations

import pickle
from pathlib import Path
from typing import Any, Iterable

# (module, name) a numpy array pickle needs, for numpy 1.x and 2.x.
ARRAY_GLOBALS = frozenset({
    ("numpy.core.multiarray", "_reconstruct"), ("numpy._core.multiarray", "_reconstruct"),
    ("numpy.core.multiarray", "scalar"), ("numpy._core.multiarray", "scalar"),
    ("numpy", "ndarray"), ("numpy", "dtype"),
})


class _ArrayUnpickler(pickle.Unpickler):
    def find_class(self, module: str, name: str):  # noqa: D401
        if (module, name) in ARRAY_GLOBALS:
            return super().find_class(module, name)
        raise pickle.UnpicklingError(f"refused: this file may hold only arrays, not {module}.{name}")


def load_array_pickle(path: str | Path) -> Any:
    """Unpickle `path` allowing numpy arrays and plain containers only; anything else raises UnpicklingError."""
    with open(path, "rb") as fh:
        return _ArrayUnpickler(fh).load()


def torch_load_weights(path: str | Path, allow: Iterable[Any] = ()) -> Any:
    """`torch.load(path, weights_only=True)` on the CPU; `allow` names further globals (e.g. `slice`)."""
    import torch
    allow = list(allow)
    if allow:
        with torch.serialization.safe_globals(allow):
            return torch.load(path, map_location="cpu", weights_only=True)
    return torch.load(path, map_location="cpu", weights_only=True)


BLEND_FILE = "blend.npz"
LEGACY_BLEND_FILE = "blend.pkl"


def save_blend(folder: str | Path, coords: list, masks: list, boxes: list) -> Path:
    """Write the blend data of a prepared look as `blend.npz` (one array per mask; boxes as integers)."""
    import numpy as np
    folder = Path(folder)
    arrays = {"coords": np.asarray([[int(v) for v in c] for c in coords], dtype=np.int64).reshape(-1, 4),
              "boxes": np.asarray([[int(v) for v in b] for b in boxes], dtype=np.int64).reshape(-1, 4)}
    for i, mask in enumerate(masks):
        arrays[f"mask_{i:05d}"] = np.asarray(mask)
    target = folder / BLEND_FILE
    with open(target, "wb") as fh:
        np.savez(fh, **arrays)
    return target


def load_blend(folder: str | Path) -> dict[str, list]:
    """`{"coords", "masks", "boxes"}` of a prepared look: `blend.npz`, else a legacy `blend.pkl` (arrays only)."""
    folder = Path(folder)
    if (folder / BLEND_FILE).is_file():
        import numpy as np
        with np.load(folder / BLEND_FILE, allow_pickle=False) as data:
            coords = [[int(v) for v in row] for row in data["coords"]]
            boxes = [[int(v) for v in row] for row in data["boxes"]]
            masks = [data[f"mask_{i:05d}"] for i in range(len(coords))]
        return {"coords": coords, "masks": masks, "boxes": boxes}
    blend = load_array_pickle(folder / LEGACY_BLEND_FILE)
    if not isinstance(blend, dict) or not {"coords", "masks", "boxes"} <= set(blend):
        raise pickle.UnpicklingError("blend.pkl does not hold coords, masks and boxes")
    return {"coords": blend["coords"], "masks": blend["masks"], "boxes": blend["boxes"]}
