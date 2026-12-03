"""Runs inside Blender: render one piece of a Moon-Pie render with Cycles on the GPU(s) this process can see.

    blender -b scene.blend --python-exit-code 3 --python render_piece.py -- <piece.json>

piece.json: {"out": dir, "frames": {"start", "end", "step"}, "width", "height", "samples", "denoise", "seed",
"transparent", "border": null | {"min_y", "max_y"}, "format": "png" | "jpg" | "exr", "device": "CUDA" | "OPTIX"}.
Writes <out>/frame-<number>.<ext> per frame and prints `MOONPIE_FRAME_DONE <n>` after each, which the worker reads
for progress. Exit code 4: no GPU of the asked type is visible (the worker reports it instead of rendering on CPU).
"""
import json
import os
import sys

import bpy  # noqa: provided by Blender

FORMATS = {"png": ("PNG", "png"), "jpg": ("JPEG", "jpg"), "exr": ("OPEN_EXR", "exr")}


def use_gpu(device: str) -> list[str]:
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = device
    # Blender 3+ has get_devices(); refresh_devices() on 4.x. Either fills prefs.devices.
    for name in ("refresh_devices", "get_devices"):
        fn = getattr(prefs, name, None)
        if fn:
            try:
                fn()
                break
            except Exception:  # noqa: BLE001
                continue
    used = []
    for dev in prefs.devices:
        dev.use = dev.type == device
        if dev.use:
            used.append(dev.name)
    return used


def main() -> None:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    with open(argv[0], encoding="utf-8") as fh:
        piece = json.load(fh)
    scene = bpy.context.scene
    render = scene.render
    render.engine = "CYCLES"
    used = use_gpu(piece.get("device", "CUDA"))
    if not used:
        print(f"MOONPIE_ERROR no {piece.get('device', 'CUDA')} GPU is visible to Blender", flush=True)
        sys.stdout.flush()
        os._exit(4)
    print("MOONPIE_DEVICES " + json.dumps(used), flush=True)
    cycles = scene.cycles
    cycles.device = "GPU"
    cycles.samples = int(piece["samples"])
    cycles.use_denoising = bool(piece.get("denoise", True))
    if piece.get("seed") is not None:
        cycles.seed = int(piece["seed"])
        cycles.use_animated_seed = False
    render.resolution_x = int(piece["width"])
    render.resolution_y = int(piece["height"])
    render.resolution_percentage = 100
    render.film_transparent = bool(piece.get("transparent", False))
    render.use_persistent_data = True
    border = piece.get("border")
    if border:
        render.use_border = True
        render.use_crop_to_border = True
        render.border_min_x, render.border_max_x = 0.0, 1.0
        render.border_min_y, render.border_max_y = float(border["min_y"]), float(border["max_y"])
    else:
        render.use_border = False
    file_format, ext = FORMATS[piece.get("format", "png")]
    image = render.image_settings
    image.file_format = file_format
    image.color_mode = "RGBA" if render.film_transparent and file_format != "JPEG" else "RGB"
    if file_format == "PNG":
        image.color_depth = "8"
        image.compression = 15
    elif file_format == "JPEG":
        image.quality = 92
    frames = piece["frames"]
    out = piece["out"]
    for frame in range(int(frames["start"]), int(frames["end"]) + 1, max(1, int(frames.get("step", 1)))):
        scene.frame_set(frame)
        render.filepath = os.path.join(out, f"frame-{frame:07d}.{ext}")
        bpy.ops.render.render(write_still=True)
        print(f"MOONPIE_FRAME_DONE {frame}", flush=True)


main()
