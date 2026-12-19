# render: Blender + Cycles

Renders Blender scenes with Cycles on the GPU this worker was given. The server splits one render over several of
these workers (a still into strips, an animation into runs of frames) and joins the pieces: see
[docs/RENDER.md](../../docs/RENDER.md).

Not ported from anything; new for Moon-Pie. Blender is run as an external program (GPL, not linked).

## Ops

| Op | Spec | Writes |
|---|---|---|
| `scene` | `blend` and / or `script` (paths inside the job folders), `sandbox`, `timeout_s` | `scene.blend` (external files packed in), `scene.json` (frame range, size, samples, fps, camera, Blender version) |
| `render` | `scene`, `frames {start, end, step}`, `width`, `height`, `samples`, `denoise`, `seed`, `transparent`, `border {min_y, max_y}` or null, `format` (`png`, `jpg`, `exr`), `device` (`CUDA`, `OPTIX`), `sandbox`, `timeout_s` | `frame-<number>.<ext>` per frame |

`load` only checks that `blender --version` runs; there are no weights. Each job is one Blender process:

```
blender -b [in.blend | --factory-startup] --disable-autoexec --python-exit-code 3 [--python scene.py] --python blender/prepare_scene.py -- <out>
blender -b scene.blend --disable-autoexec --python-exit-code 3 --python blender/render_piece.py -- <piece.json>
```

Progress comes from Cycles' `Sample a/b` lines and the script's `MOONPIE_FRAME_DONE <n>`. Exit code 3 (the
scene script raised) is reported as a 422 with the end of Blender's output; exit code 4 means no GPU of the asked
type is visible (the piece fails instead of rendering on the CPU). Cancel kills the Blender process group.

## Sandbox

With `sandbox: true` (the server sends it unless `generators.render.sandbox` is `off`), Blender runs under
`bwrap --unshare-all --die-with-parent --new-session --clearenv`: no network, `/usr`, `/lib*`, `/bin`, a few `/etc`
files, `/sys`, the Blender install and the job's inputs read-only, the job's output folder writable, `/tmp` a tmpfs,
and only `/dev/nvidia*` and `/dev/dri` of the devices. The environment is rebuilt from scratch (`PATH`, `HOME=/tmp`,
`CUDA_VISIBLE_DEVICES` and the CUDA settings the worker was started with).

## Needs

- Blender 4.2 LTS or newer for Linux: `$BLENDER_BIN`, else the newest `$STUDIO_TOOLS_DIR/blender*/blender`.
- `bwrap` (bubblewrap) for the sandbox.
- Any Python with `starlette` and `uvicorn` for the worker itself (the manifest uses the 3D workbench's `trellis1`).
