"""Runs inside Blender (after the scene script, if any): pack the scene into one .blend and say what it has.

    blender -b [in.blend] --python-exit-code 3 [--python scene.py] --python prepare_scene.py -- <out_dir>

Writes <out_dir>/scene.blend (external images, fonts and sounds packed in) and <out_dir>/scene.json. The render
pieces open scene.blend, so every piece sees exactly the scene the script built once.
"""
import json
import os
import sys

import bpy  # noqa: provided by Blender


def main() -> None:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    if not argv:
        raise SystemExit("prepare_scene.py needs the output folder after --")
    out = argv[0]
    scene = bpy.context.scene
    render = scene.render
    try:
        bpy.ops.file.pack_all()
    except Exception as exc:  # noqa: BLE001 - a missing external file is reported, the render may still work
        print(f"MOONPIE_WARN could not pack every external file: {exc}", flush=True)
    samples = None
    if hasattr(scene, "cycles"):
        try:
            samples = int(scene.cycles.samples)
        except Exception:  # noqa: BLE001
            samples = None
    percent = max(1, int(render.resolution_percentage)) / 100.0
    info = {
        "frame_start": int(scene.frame_start),
        "frame_end": int(scene.frame_end),
        "frame_current": int(scene.frame_current),
        "frame_step": int(scene.frame_step),
        "fps": round(render.fps / (render.fps_base or 1.0), 3),
        "width": int(round(render.resolution_x * percent)),
        "height": int(round(render.resolution_y * percent)),
        "samples": samples,
        "camera": scene.camera is not None,
        "engine": render.engine,
        "blender": bpy.app.version_string,
        "objects": len(scene.objects),
    }
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out, "scene.blend"), compress=False, copy=True)
    with open(os.path.join(out, "scene.json"), "w", encoding="utf-8") as fh:
        json.dump(info, fh)
    print("MOONPIE_SCENE " + json.dumps(info), flush=True)


main()
