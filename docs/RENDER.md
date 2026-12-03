# Render (Blender + Cycles)

Render puts the GPUs to work on 3D scenes. Give it a Blender scene, either a `.blend` file or a Python script that
builds the scene, and Cycles renders it on one, two or three GPUs at once. A still picture is cut into horizontal
strips, an animation into runs of frames; each GPU renders its own piece, and the server joins them into one
picture, a video or a zip of frames.

- In the app: **Workflows > Make > Render** (`/workflows/render`): the form, your renders and their files.
- Agents: the `render_scene` tool (chat and agent sessions). The agent writes a bpy script, starts with
  `preview: true` for a quick look, then renders for real.
- API: `POST /v1/renders` (scope `render`), `GET /v1/renders` for what is possible here.
- Settings: `generators.render.*` ([CONFIGURATION.md](CONFIGURATION.md)) and the pool model
  `pool.models.render` ([GPU-POOL.md](GPU-POOL.md)).

## Using it

1. **The scene.** Paste a Python script, or pick a `.blend` (uncompressed, up to 256 MB; pack its textures first
   with *File > External Data > Pack Resources*). A script runs after the `.blend` is opened, so you can send both:
   a `.blend` with the models and a script that sets the camera or the lights. **Use the example scene** fills in a
   small scene (three spheres, a light, a camera turning once in 48 frames).
2. **What to render.** *One picture* (PNG, JPG or EXR) of a frame, or an *Animation* of frames `start..end` (MP4
   video, or PNG or EXR frames in a zip). Size, samples and the frame range default to the scene's own.
3. **GPUs.** How many may work on it at once, up to `generators.render.max_gpus` (3) and never more than the GPUs
   the render worker may use. More GPUs finish sooner when they are free; while they are busy the pieces wait.
4. **Quick preview** renders one still at half size with 16 samples on one GPU: a check of the camera and the
   lights before an hour-long render.
5. **Render.** The card shows the pieces as they finish and which GPUs ran them. When it is done: the picture or
   video, `frames.zip` for animations, a poster, and `scene.json` (what the scene said about itself).

A render can be stopped at any time; the pieces that are running are cancelled.

### Writing the scene script

The script runs in Blender 4.2's Python (`bpy`), starting from Blender's default scene (a cube, a light and a
camera; delete what you do not want). It must leave a camera in `scene.camera`. Things it can set that the request
does not override: the frame range (`scene.frame_start`, `scene.frame_end`), the size
(`scene.render.resolution_x`, `_y`), the samples (`scene.cycles.samples`) and the frame rate. Anything in the request
wins over the scene.

```python
import bpy, math
scene = bpy.context.scene
for obj in list(scene.objects):
    bpy.data.objects.remove(obj, do_unlink=True)
bpy.ops.mesh.primitive_uv_sphere_add(radius=1, location=(0, 0, 1))
bpy.ops.object.shade_smooth()
bpy.ops.mesh.primitive_plane_add(size=20)
bpy.ops.object.light_add(type="AREA", location=(3, -3, 5))
bpy.context.object.data.energy = 800
bpy.ops.object.camera_add(location=(0, -7, 2.5), rotation=(math.radians(75), 0, 0))
scene.camera = bpy.context.object
```

The script runs once, in the *scene* step; every piece then opens the saved `scene.blend`, so every GPU renders
exactly the same scene (random seeds included).

## How it is split

| Mode | Pieces | Joined by |
|---|---|---|
| Still | One horizontal strip per GPU, through Cycles' render border (cropped to it). Neighbouring strips overlap by 24 rows, so the denoiser sees past the edge; the overlap is cut away when joining | ffmpeg `crop` + `vstack`: the result is pixel for pixel the full picture |
| Animation | Runs of frames, about four per GPU, so a GPU that finishes early takes the next run | ffmpeg: H.264 MP4 (`yuv420p`, CRF 18), and every frame in `frames.zip` named by its frame number |

At most `gpus` pieces are queued at a time. Each piece is a hidden job of the pool model `render` (one GPU per
replica, up to three replicas), so the pool scales the render worker out to as many GPUs as there are pieces
waiting, within its rules: it never evicts busy work, and the other models keep their priorities. An EXR still is
rendered whole on one GPU (strips are joined as 8-bit pictures). A preview always uses one GPU.

**GPU 0 is left out** by default: each piece carries the per-job constraint `exclude_gpus: [0]`, so the language
model pinned there is never disturbed. Set `generators.render.allow_gpu0` to let renders use it too. The pool
model's own `eligible` list (the manifest says `[3, 2, 1]`) is the other limit.

## What happens

`POST /v1/renders` checks the request, stores the `.blend` (`inputs/scene-in.blend`, checked by its `BLENDER`
header) and the script (`inputs/scene.py`), and answers `202` with one `render` job (`rnd_…`). The server prepares
that job itself (`apps/server/src/generators/render.ts`):

| Step | Worker op | What |
|---|---|---|
| 1. Scene | `scene` | Blender opens the `.blend` (its own scripts never run: `--disable-autoexec`), runs the script, packs external files into `scene.blend` and writes `scene.json`: frame range, size, samples, fps, camera, Blender version. No camera: the render stops with a clear error |
| 2. Pieces | `render` | Each piece opens `scene.blend` and renders its strip or frames with Cycles on its GPU (CUDA by default, OptiX with `generators.render.device`). Progress comes from Cycles' sample count |
| 3. Join | ffmpeg, on the server | Strips stacked, frames joined into the video, the zip, a poster |

A restart of the server picks the job up where it was: the scene and every finished piece are kept in the job's
`work/` folder until the end.

### The sandbox

Blender runs Python from the request, so every Blender process of the worker runs in **bubblewrap** (`bwrap`): no
network, an empty environment, only the system libraries, the Blender install and the GPU devices read-only, the
job's input folder read-only and its output folder writable. A script cannot reach the server's data, keys or other
jobs' files. `generators.render.sandbox: off` turns this off (only for a machine where bubblewrap cannot run, and
only with trusted users); `generators.render.allow_scripts: false` refuses scripts altogether and accepts `.blend`
files only.

## Setting it up

1. **Blender 4.2 LTS for Linux**, unpacked under `$MOONPIE_RUNTIME/tools` (the 3D workbench uses the same one):

   ```sh
   cd "$MOONPIE_RUNTIME/tools"
   curl -LO https://download.blender.org/release/Blender4.2/blender-4.2.23-linux-x64.tar.xz
   tar xf blender-4.2.23-linux-x64.tar.xz
   ```

   The worker finds `$STUDIO_TOOLS_DIR/blender*/blender` (the newest), or the path in `BLENDER_BIN`.
2. **bubblewrap**: `sudo apt install bubblewrap`.
3. **The pool model**, in `config.json`:

   ```json
   "pool": { "models": { "render": { "eligible": [3, 2, 1], "max_replicas": 3 } } }
   ```

   The worker runs in any Python environment with `starlette` and `uvicorn` (the manifest uses the 3D workbench's
   `trellis1`); Blender brings its own Python. Each replica takes one GPU and about 12 GB of VRAM (Cycles' own use
   depends on the scene) and leaves 120 s after its last piece (`idle_ttl_s`).
4. **Keys and roles**: the scope `render` (owners and operators have it). Give it to an agent's key to let the agent
   render.

`GET /v1/renders` says whether it is ready (`available`, and `reason` when it is not), how many GPUs a render may
use, and the limits.

## API

```sh
curl -s $MOONPIE_URL/v1/renders -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d "$(jq -n --rawfile s scene.py '{script: $s, mode: "animation", frame_start: 1, frame_end: 96, samples: 128, gpus: 3}')"
# 202 -> {"id": "rnd_...", "kind": "render", "state": "running", ...}
curl -sN $MOONPIE_URL/v1/jobs/rnd_.../events -H "Authorization: Bearer $MOONPIE_API_KEY"   # progress
curl -s  $MOONPIE_URL/v1/jobs/rnd_.../files/video.mp4 -H "Authorization: Bearer $MOONPIE_API_KEY" -o turntable.mp4
```

| Field | Default | |
|---|---|---|
| `script` | | Python that builds or changes the scene (up to 200,000 characters) |
| `blend` | | The `.blend`, base64 or a data URL. `script` and / or `blend` is required |
| `mode` | `still` | `still` or `animation` |
| `format` | `png` / `mp4` | Still: `png`, `jpg`, `exr`. Animation: `mp4`, `png`, `exr` (frames in a zip) |
| `frame` | the scene's current frame | The frame of a still |
| `frame_start`, `frame_end`, `frame_step` | the scene's | The frames of an animation, at most `generators.render.max_frames` (2400) |
| `width`, `height` | the scene's, else 1920x1080 | 16 to 8192 |
| `samples` | the scene's, else 128 | 1 to 8192, denoised unless `denoise: false` |
| `fps` | the scene's, else 24 | The video's frame rate |
| `gpus` | 1 for a still, `default_gpus` (2) for an animation | 1 to `max_gpus` |
| `preview` | false | Half size, 16 samples, one still on one GPU |
| `transparent` | false | Film transparent (PNG, EXR) |
| `seed` | the scene's | Cycles' seed, the same on every piece |
| `name` | | The job's name in the library |

Files of a finished job: `image.png` / `image.jpg` / `image.exr` (a still) or `video.mp4` and `frames.zip` (an
animation), `poster.jpg`, `scene.json`. `metadata`: `mode`, `format`, `width`, `height`, `samples`, `frames`, `fps`,
`duration`, `pieces`, `gpus`, `gpus_used`, `elapsed_seconds`, `blender`. While it runs, `message` says how many
pieces are done and on which GPUs.

## Limits and notes

- No GPU of the asked type visible to Blender: the piece fails with that message instead of rendering on the CPU.
- Eevee scenes are rendered with Cycles (the engine is set per piece).
- A scene that needs add-ons, linked libraries or files outside the `.blend` that could not be packed may not
  render the same; `MOONPIE_WARN` lines in the worker log say what could not be packed.
- Simulation caches (fluids, cloth) are not baked by the worker: bake them in the `.blend` first.
