# Workers `3d` and `3d-post`

Two processes, because the libraries live in two existing Python environments:

| Worker | Entry / manifest | Env | GPU | Does |
|---|---|---|---|---|
| `3d` | `worker.py` / `manifest.json` | `ai3d/envs/trellis2` (py 3.10, torch 2.6.0+cu124; no open3d / xatlas / pxr) | 1 | TRELLIS.2 generation, PBR bake, Pixal3D subprocess |
| `3d-post` | `post_worker.py` / `manifest.post.json` | `ai3d/envs/trellis1` (py 3.10; open3d 0.18, xatlas, pxr, trimesh, sklearn, skimage) | none | preview, export, segment, parts |

```
CUDA_VISIBLE_DEVICES=1 <trellis2>/bin/python workers/3d/worker.py --port N [--load]
<trellis1>/bin/python workers/3d/post_worker.py --port N          # no /load needed, every op is a CPU op
```

## Ported from (`$MOONPIE_RUNTIME/studio/services/`)

| New file | Legacy source | Runs in |
|---|---|---|
| `worker.py` | `worker_trellis2.py` (`_run`, `/bake`, `_release_cuda_state`, `_patch_sampler_progress`, `_multi_view`, watchdog) + `studio_api.py` (`GenerateRequest`, `ENGINES` params, `create_asset` checks, `run_pixal_job`) | trellis2 |
| `trellis_common.py` | `worker_trellis2.py`: `_load_o_voxel_without_postprocess`, `_patch_sparse_conv_for_volta`, `_clear_cuda_error`, `_save_mesh`, `AABB`, `BASE_MESH_FACES` | trellis2 and pixal3d |
| `image_prep.py` | `studio_api.decode_image` (:132-175) | trellis2 |
| `to_glb_free.py`, `uv_raster.py` | same names (GPU bake; need cumesh, flex_gemm, cv2, trimesh, torch) | trellis2 |
| `pixal_job.py` | same name (one-shot subprocess) | pixal3d |
| `post_worker.py` | `studio_api.py`: `BuildOptions`, `Box`, `PartState`, `SegmentRequest`, `preview`, `export`, `segment`, `get_parts`, `run_build` error mapping, `require_mesh` | trellis1 |
| `studio_post.py`, `components.py`, `parts_vehicle.py`, `blender_convert.py` | same names (`blender_convert.py` runs inside Blender's own Python) | trellis1 |

Checked with read-only imports: the trellis2 env has no open3d, xatlas, pxr, sklearn or skimage; the trellis1 env has all of
them. `to_glb_free` / `uv_raster` need cumesh + flex_gemm, which the post worker never imports.

## Edits to the copied helper modules (everything else is byte-for-byte)

`to_glb_free.py`, `uv_raster.py`, `components.py`, `parts_vehicle.py`, `blender_convert.py`: **no edits**.

`studio_post.py` (all marked `Moon-Pie:` in the file):
1. Module docstring.
2. `OUTPUT_DIR`, `JOB_ID` and the old `job_path` removed. New `JobRef(str)`: the value the code passes around as `job_id`
   is now the generation job's output directory (still a `str`, so it stays the cache key) and carries `parts` (parts
   file path), `parts_writable`, `pbr_glb` (baked GLB path) and `stem`. New `job_path(job_id, suffix)` maps
   `.npz` → `<source_dir>/mesh.npz`, `.gaussian.ply` → `<source_dir>/gaussian.ply`, `.parts.npz` → `JobRef.parts` or
   `<source_dir>/parts.npz`.
3. `stored_vehicle`: re-saves a parts file that lacks wheel data only when `parts_writable` (never writes into another
   job's output).
4. `stored_parts`: deletes an old proxy-only parts file only when `parts_writable`.
5. `build_core`: the cache key also contains the parts file's path, mtime and size (the legacy cache was dropped by
   `drop_caches(job_id)` whenever the one parts file changed; parts files now come from any segment job).
6. `PBR_HOOK` removed. `pbr_glb()` reads `JobRef.pbr_glb` (still `RuntimeError("PBR baking is not available")` without
   one). New helper `pbr_bake_request(opts, max_size)` returns the `(target_faces, texture_size)` the hook was called with.
7. `export_asset`: `stem = job_id.stem or "trellis-" + <source_dir name>[:8]` instead of `"trellis-" + job_id[:8]`.

Verified: for the same mesh the legacy module and this copy return byte-identical GLB, OBJ, STL, PLY, glTF/OBJ zip
members and previews (vertex, baked atlas, cut boxes, height/pivot/up-axis, components and cluster parts).

`pixal_job.py`: CRLF line endings became LF; docstring; `PR_SET_PDEATHSIG` (dies with the worker); the job spec is read
first; `sys.path` = this folder + `job["pixal_src"]` + `job["trellis2_src"]`; `import trellis_common as worker` +
explicit `worker.load_o_voxel_without_postprocess()` (the legacy import of `worker_trellis2` did that as a side effect);
NAF repo, model dir and temp dir come from the spec (`naf_dir`, `model_dir`, `tmp_dir`);
`worker.save_mesh(Path(job["output_dir"]), ...)`. The generation code and every diagnostic are unchanged.

`trellis_common.save_mesh` writes `mesh.npz` (legacy `<id>.npz`) and `voxels.t2vox.pt` (legacy `<id>.t2vox.pt`) into the
given directory; the voxel file is now also written to a temp name and renamed (legacy wrote it in place).
`patch_sparse_conv_for_volta` is guarded so a second `/load` in one process does not wrap the wrapper.

---

# Worker `3d` (GPU)

Model stays resident like the legacy worker: `Trellis2ImageTo3DPipeline` is a low-VRAM pipeline, `pipeline.cuda()` only
selects the device, the weights (about 16 GB RSS) stay in host RAM and each phase moves its own model to the GPU and
back. Between jobs the worker has **~0 GiB allocated** (legacy `/health`: `allocated_gib: 0.0`; only the CUDA context
remains). Consequences:

- `/unload` `park` is essentially the idle state: it runs `_release_cuda_state()` and keeps the pipeline in RAM; the next
  `/load` answers at once (`resumed_from_park: true`). `supports_park: true`.
- `/unload` `unload` drops the pipeline (host RAM is released, the next `/load` reads the weights again).
- The scheduler can place another model on the GPU while this worker idles only if it accepts that a 3D job needs its
  VRAM gate again when it starts (`vram_mb` 30000; GPU 1: 24000; GPU 3: 22000; real peaks <= 18 GiB).

One lock (`gpu_lock`, as in the legacy worker) serialises `generate`, `bake` and `generate_pixal` inside the process.

Environment (all optional, defaults = legacy): `TRELLIS2_MODEL_DIR` (`ai3d/models/trellis2-local`), `TRELLIS2_CONV`
(`explicit` = V100 explicit-GEMM sparse conv; anything else = FlexGEMM's Triton kernels), `TRELLIS2_REMESH` (`1`),
`TRELLIS2_SNAP` (`1`), `TRELLIS2_BAKE_WATCHDOG_S` (`840`), `PYTORCH_CUDA_ALLOC_CONF` (set to
`expandable_segments:True` if unset), `ATTN_BACKEND` / `SPARSE_ATTN_BACKEND` (set to `xformers` if unset),
`AI3D_ROOT` (`$MOONPIE_RUNTIME`), `TRELLIS2_SRC_DIR`, `PIXAL3D_PYTHON`, `PIXAL3D_SRC_DIR`, `PIXAL3D_MODEL_DIR`,
`PIXAL3D_NAF_DIR`.

`/load` options: none. `/health.details`: `engine`, `pipeline_in_ram`, `parked`, `busy_with` (job id holding the GPU
lock), `conv`, `allocated_gib` (null until CUDA is initialised), `bake_watchdog_s`, `pixal3d_available`.

## Op `generate` (default, `requires_model: true`)

| Field | Type / default / limits |
|---|---|
| `images` | 1..8 blob references (views of one object). Required |
| `engine` | `trellis2` (default) or `pixal3d` (then it behaves exactly like `generate_pixal`) |
| `mode` | `stochastic` (default) or `multidiffusion` (multi-view only). The studio's "Make side and back views first" sends drawn views with `multidiffusion` ([MULTIVIEW-3D](../../docs/MULTIVIEW-3D.md)) |
| `seed` | int 0..2^62, default 42 |
| `resolution` | `512`, `1024`, `1024_cascade` (default), `1536_cascade`; `null` = default |
| `params` | `ss_steps` 1..50 (12), `ss_cfg` 0..20 (7.5), `shape_steps` 1..50 (12), `shape_cfg` 0..20 (7.5), `tex_steps` 1..50 (12), `tex_cfg` 0..20 (1.0); `*steps` are cast to int |
| `gaussian` | bool, default false (echoed; no engine writes a splat) |

Legacy messages kept: `Unknown parameter X`, `X must be between a and b`, `Pixal3D currently supports only 1024 cascade`,
`Pixal3D does not support multi-view input`, and for image N (1-based) `Image N: <reason>` with the `decode_image`
reasons: `Image data is not valid base64`, `Each image must be between 1 byte and 16 MiB`,
`Use a PNG, JPEG, WebP, BMP, GIF, or TIFF image`, `Image sides must be at most 4096 pixels`,
`Image sides must be at least 32 pixels`, `The transparency mask contains no visible object pixels`,
`An image has no transparency and no solid black background. ...`,
`No removable black background was found at the image edges`, `An image could not be decoded. ...`.
Schema and parameter errors are refused before the job starts (HTTP 422); image errors arrive as the job's `error`
event (`invalid_spec`, `http_status` 422) because images are decoded inside the job.

Image preparation (unchanged): any alpha < 255 → kept (`existing_alpha`); else black (max channel <= 24) pixels
connected to the border become transparent when >= 35% of the border is black and >= 32 pixels are removed
(`pure_black_border`). The TRELLIS.2 pipeline then runs its own `preprocess_image` (BiRefNet is skipped for images that
already have alpha).

Outputs: `mesh.npz` (`vertices` float32 Y-up, `faces` int32, `vertex_attrs` float32 Nx6 = rgb + 3 PBR channels,
`resolution` int32 voxel grid; decimated to <= 2,000,000 faces), `voxels.t2vox.pt` (torch: full `vertices`, `faces`,
`coords`, `attrs` half, `layout`, `voxel_size`, `grid`; input of `bake`), `in<i>.png` (prepared RGBA inputs, at most
1024 px, as the Studio saved `<id>.in<i>.png`).

Metadata: `engine`, `model`, `seed`, `mode`, `resolution`, `params`, `gaussian`, `inputs`,
`preparation` (`[{background_method}]`), `background_removed` (first image used `pure_black_border`), `faces`,
`peak_allocated_gib`, `peak_vram_mb`, `elapsed_seconds`.

Stages (legacy names): `conditioning` → `sparse_structure` → `shape` (or `shape_low_res` → `shape_high_res` for
`*_cascade`) → `texture` → `saving` (0.92) → `complete` (1.0). Progress per denoising step =
`0.03 + sum(previous weights) + weight * step / steps`, weights cascade 0.10 / 0.18 / 0.27 / 0.27, single
0.12 / 0.35 / 0.30 (`step`, `steps` are in the event).

Cancellation: between two denoising steps (multidiffusion: N model calls per step), before the mesh is saved, and
while waiting for the GPU lock. Not during conditioning/BiRefNet, a decoder pass or the save, so the worst-case delay
is one decoder pass (not measured; the legacy API had no cancel). After a cancel or a failure every model is moved back to the CPU and the
cache is emptied.

Errors: GPU OOM → `out_of_memory` (retryable) with the legacy text "TRELLIS ran out of GPU memory during this request.
... Select Standard (1024) or Fast (512) and retry."; any other failure → `failed` with the exception text (what the
legacy job's `error` field held).

## Op `bake` (`requires_model: true`)

| Field | Type / default |
|---|---|
| `source_dir` | output directory of the generate job (reads `voxels.t2vox.pt`). Required |
| `target_faces` | int 1000..2,000,000, default 500000 |
| `texture_size` | 512, 1024, 2048 (default), 4096 |
| `remesh` | bool or null; null = `TRELLIS2_REMESH` (default true) |
| `snap` | bool or null; null = `TRELLIS2_SNAP` (default true) |

Output: `pbr-<target_faces>-<texture_size>-<remesh 0|1>[-nosnap].glb` in the job's `output_dir` (written to
`*.tmp.glb`, then renamed). If that file already exists in `output_dir` the job answers at once with `cached: true`:
to keep the legacy bake cache, give every bake of one generation the same `output_dir` (for example the generation's
own directory or a `bakes/` folder next to it).

Metadata: `file`, `path`, `cached`, `target_faces`, `texture_size`, `remesh`, `snap`, and for a fresh bake
`remesh_used` (false when the fallback ran), `faces`, `vertices`, `peak_allocated_gib`, `peak_vram_mb`,
`free_gib_at_start`, `bake_seconds`.

Behaviour kept from the legacy `/bake`:
- starts from an empty card (`_release_cuda_state` before and after);
- with `remesh` it first tries the dual-contouring remesh and, on GPU OOM, once more with plain decimation;
- still out of memory → error `out_of_memory`, `http_status` 507, message `TRELLIS bake out of GPU memory: <first
  line> (<free> GiB free at start, remesh <bool>)`, after `clear_cuda_error()` (reads `cudaGetLastError`, otherwise
  CuMesh's failed malloc poisons the next CUDA call);
- watchdog: a bake attempt running longer than 840 s makes the process `os._exit(1)` (the CPU UV unwrap sometimes never
  returns and would hold the GPU lock for good). The `/run` stream then ends without a final event: treat the job as
  failed and retryable and start a fresh worker (PROTOCOL.md 4.3);
- missing voxel file → `not_found`, `http_status` 404, `No PBR voxel data for this job`.

Stages: `loading voxels`, `baking`, `baking (decimation fallback)`, `exporting` (the legacy op was one blocking call
without stages). Cancellation: only before each attempt and before the GLB is written; a running `to_glb` cannot be
interrupted (legacy logs: 40-300 s, 4-17 GiB peak).

`voxels.t2vox.pt` is loaded with `torch.load(weights_only=False)` (its `layout` holds slice objects), as before: only
point `source_dir` at directories written by this worker.

## Op `generate_pixal` (`requires_model: false`)

Decision: Pixal3D is its **own op**, because it does not use the TRELLIS.2 model and so must not need `/load`
(`generate` with `engine: "pixal3d"` is also accepted and runs the same code, but only on a loaded worker).
**It still uses the GPU** (the subprocess inherits this worker's `CUDA_VISIBLE_DEVICES`; legacy logs: about 14 GiB
peak allocated, plus the MoGe camera model): the parent must hold this GPU's lease for the job exactly as for
`generate`, and should not run it while another process uses the card. Inside the worker it takes the same GPU lock as
`generate` and `bake` (legacy: `pixal_lock` + the pool lease), and `cpu_capacity` is 1.

Spec: `images` (exactly one), `seed` (42), `params` (same six), `resolution` (`null` or `1024_cascade`), `mode` and
`gaussian` (echoed).

What happens (as `studio_api.run_pixal_job`): the prepared image is saved, the job spec JSON
(`job_id, image, result, seed, params` + the path fields listed above) is written to a temp folder inside `output_dir`,
and `<ai3d>/envs/pixal3d/bin/python -u workers/3d/pixal_job.py <spec.json>` runs with cwd `ai3d/src/Pixal3D`, the
worker's environment plus `ATTN_BACKEND=xformers` and `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True` (minus
`MOONPIE_WORKER_TOKEN` and `PYTHONPATH`), stdout+stderr to `pixal.log`, timeout 1800 s. The child stays in the worker's
process group. Non-zero exit or no result file → `failed`: `Pixal generation failed (exit N): <last 1800 characters of
the log>`. Timeout → `failed`: `Pixal generation timed out after 1800 seconds`.

Outputs: `mesh.npz`, `voxels.t2vox.pt`, `in0.png`, `pixal.log`. Metadata as `generate` plus `gpu`
(`engine: "pixal3d"`, `resolution: "1024_cascade"`, `faces` and `peak_allocated_gib` from the child's result JSON).
Stages: `Generating with Pixal3D on GPU <n> (includes model loading)` (progress fixed at 0.02, as before), `complete`.
Cancellation: checked every 0.5 s; the child gets SIGTERM, then SIGKILL after 10 s.

## Scheduler rules the parent must keep (legacy pool, spec 0.4.1 / 0.4.4)

- VRAM gate 30000 MiB; GPU 1: 24000; GPU 3: 22000. Home GPU 1, eligibility `[1, 2, 3, 0]`, priority 0, no idle TTL.
- **GPU 3 PBR budget**: a `bake` may run on GPU 3 only if `target_faces * (texture_size / 4096)^2 <= 125000`
  (`manifest.scheduler_rules`).
- Bake `out_of_memory` (507): retry on a fresh lease, up to 3 tries, 20 s apart.
- Pre-bake after each successful generation: `(100000, 2048)` then `(100000, 4096)`, lowest priority, never ahead of a
  queued generation.

---

# Worker `3d-post` (CPU)

All ops have `requires_model: false`; `cpu_capacity` 4 (the Studio ran builds on a 2-thread and PBR builds on another
2-thread executor; its 8 export threads mostly waited for bakes). Caches as before: 3 base meshes, 4 built cores (LRU);
`/unload` clears them.

Common inputs: `source_dir` = output directory of the generate job (must hold `mesh.npz`, else `not_found` with
`http_status` 409 `This job has no mesh yet`); `parts_dir` = output directory of the `segment` job to apply, or `null`
(then `<source_dir>/parts.npz` is used when present). Deleting parts (legacy `DELETE .../parts`) = the parent stops
passing `parts_dir`. Paths must be inside `input_dir`, `output_dir`, `$MOONPIE_HOME` or a read root.

Error mapping (legacy `run_build`): `FileNotFoundError` → `not_found` / 404, `ValueError` → `invalid_spec` / 422,
`RuntimeError` → `failed` / `http_status` 500.

BuildOptions (fields of `preview` and `export`, top level of the spec; defaults in brackets): `target_faces`
100..5,000,000 or null [null], `remove_debris` 0..0.5 [0], `smooth` [true], `boxes` (<= 64 of `{id 100..10000, min[3],
max[3]}`), `clean_wheels` [false], `remove_wipers` [false], `wheel_style` `auto|spoke|disc`, `texture`
`vertex|baked|pbr` [vertex], `texture_size` 512|1024|2048|4096 [2048], `part_state`
`{"<partId>": {name <= 48, visible [true], color "#rrggbb"}}`, `up_axis` `Y|Z`, `height` 0..100000 [0], `pivot`
`keep|center|bottom`, plus `pbr_glb` (path, required with `texture: "pbr"`).

## Op `preview` (default)

Output `preview.glb`. Metadata: `faces`, `vertices`, `parts`, `source_faces` (the legacy `X-Mesh-Faces`,
`X-Mesh-Vertices`, `X-Mesh-Parts`, `X-Mesh-Source-Faces` headers), `textured`, `file`, `mime`, `size_bytes`, and with
`texture: "pbr"` `pbr_bake: {target_faces, texture_size}`.

## Op `export`

Extra fields: `fmt` (`glb, gltf, obj, fbx, blend, usdz, stl, ply, npz, gaussian`; the server's `GET /v1/engines` does not list
`gaussian`, since no engine writes a splat), `stem` (file stem and scene title,
`^[A-Za-z0-9_.-]{1,80}$`; null = `trellis-<first 8 characters of the source_dir name>`).

Output file name = the legacy default download name: `<stem>.glb`, `.zip` (gltf: `<stem>.gltf` + `scene.bin` +
`texture.png`; obj with a texture: obj + mtl + texture), `.obj` (`text/plain`, untextured), `.fbx`, `.blend` (Blender,
900 s timeout), `.usdz`, `.stl`, `.ply`, `.npz` (raw copy of `mesh.npz`), `<stem>-gaussian.ply` (`not_found` 404
`This job was generated without a Gaussian splat` when `<source_dir>/gaussian.ply` is absent, i.e. always for the
current engines). Metadata: `file`, `filename`, `mime`, `format`, `size_bytes`; with PBR also `pbr_bake` and `edited`.

Export-only semantics: hidden parts are dropped (422 `Every part is hidden; nothing to export`), a part colour becomes
`baseColorFactor`, `height` scales to that size along the up axis, `pivot` recentres, `up_axis: "Z"` rotates only
`obj`, `ply`, `stl`. `?filename=` of the legacy route (sanitised download name) is the parent's business.

422 rules (`invalid_spec`): unknown `fmt` or any out-of-range BuildOptions value (schema); `texture: "pbr"` with a
format outside `glb, fbx, blend, obj, usdz, stl` → `PBR textures export as GLB, FBX, Blender, OBJ, USDZ or STL.`;
`texture: "pbr"` without `pbr_glb`; a `pbr_glb` named `pbr-<f>-<s>-…glb` whose numbers differ from what the options
need; `texture: "baked"` with more than 400,000 faces → `Texture baking needs 400,000 faces or fewer (this mesh has
N). Lower the polygon count first.`; every part hidden. 500: `Blender is not installed on the server`,
`Blender conversion failed: …`.

## Bake-then-export: what the parent does for `texture: "pbr"`

The legacy Studio called the GPU worker from inside the CPU pipeline (`PBR_HOOK`). Now the parent orchestrates it:

1. Compute the bake request from the BuildOptions (the legacy `pbr_glb()` / `pbr_hook()`):
   - `target_faces = max(1000, target_faces or 500000)`
   - `texture_size = min(texture_size or 2048, 2048)` for **preview**, `min(texture_size or 2048, 4096)` for **export**
   - `remesh = (TRELLIS2_REMESH == "1")` → true, `snap = true`
   - (a `target_faces` above 2,000,000 is refused by the bake schema; the legacy worker answered 422 there too.)
2. Look for `pbr-<target_faces>-<texture_size>-<remesh 0|1>.glb` in the generation's bake directory. If it is missing,
   run op `bake` on the `3d` worker with `{source_dir, target_faces, texture_size, remesh, snap}` under a GPU lease
   (GPU 3 budget rule above). On `out_of_memory` / 507 release the lease and retry, up to 3 tries, 20 s apart.
   Only one bake per `(generation, faces, size)` at a time (legacy: thread lock + `flock`).
3. Run `preview` or `export` on `3d-post` with the same BuildOptions plus `pbr_glb: <path of that GLB>` (and
   `parts_dir`). The post worker returns the GLB as is, or splits it per part (stored parts, cut boxes) sharing the
   PBR textures, applies `clean_wheels` (parametric tyre + rim parts, ids `20+label` / `30+label`), `remove_wipers`
   (drops part 8), and for exports part visibility / colour / height / pivot; non-GLB formats are converted from that
   GLB by Blender.

Public behaviour the parent should keep around it (legacy, Cloudflare cuts requests at 100 s):
- preview with an uncached bake: answer 202 `{"status": "baking", "elapsed_seconds", "message"}` and start the bake;
- export: `npz` / `gaussian` directly; with `texture: "pbr"`, when `fmt != "glb"` or the bake is not cached or the
  export is edited (`boxes`, `height > 0`, `pivot != "keep"`, any part colour or hidden part) run it as an async export
  job (202 + status URL); otherwise synchronous. The `export` result's `edited` flag reports whether the PBR GLB went
  through the split (it also counts an existing parts file, as `export_asset` did).

## Op `segment`

Fields: `method` `vehicle` (default) | `cluster` | `components`, `count` 2..40 (8), `min_share` 0..0.2 (0.01),
`position_weight` 0..4 (1.0), `normal_weight` 0..4 (0.6), `color_weight` 0..4 (0.5).
Outputs: `parts.npz` (`labels_full` int16 per face of the full mesh, `names` JSON, `vehicle` JSON) and `parts.json`.
Metadata: `parts` = `[{id, name, share, min[3], max[3], color}]`, `method`.
`vehicle`: labels 0 Body, 1-4 Wheel, 5 Windows, 6-7 Mirror, 8 Wipers; fewer than two wheels → 422
`No wheels were found. This detector expects a car-like vehicle with visible rims; use the clustering method or the Cut box tool instead.`
`cluster`: Ward agglomerative clustering on a 20k-face proxy; `components`: connected pieces.

## Op `parts`

Fields: `source_dir`, `parts_dir`. Output `parts.json`; metadata `parts` (the list, or `null` when there is no parts
file).

Stages: `building preview` / `exporting <fmt>` / `segmenting (<method>)`, then `writing`. Cancellation: before the build
and before the file is written; a running build or Blender conversion (up to 900 s) is not interrupted.

---

# What changed against the legacy code, and why

- Dropped (the parent owns them): API keys, the GPU pool calls and leases, in-memory job tables, `/status` polling,
  `<id>.json` metadata, names, usage rows, `variations` (parent sends `seed + k`), queue limit 429, the pre-bake
  thread, export records, thumbnails (`thumb.jpg`), the 202 answers.
- Flat `outputs/3d/<id>.*` → one directory per job with fixed names (`mesh.npz`, `voxels.t2vox.pt`, `in<i>.png`,
  `parts.npz`, `pbr-….glb`); later ops take `source_dir` / `parts_dir` / `pbr_glb`.
- Generation takes the six sampler values in `params` (public API shape) instead of flat fields (worker shape).
- Images arrive as blob references; a `{"path": …}` reference is confined to the allowed roots.
- Cancellation exists (the legacy API had none).
- The bake cache check looks in the job's `output_dir` (see `bake`).
- Unknown export format is refused by the schema (`fmt: must be one of …`) instead of `Unknown export format`; a missing
  `images` field by the schema instead of `Provide image_base64 or images_base64`.
- Pixal3D: all six sampler values are always written to the child's spec (the legacy passed only the ones the client
  sent; the child's defaults are the same numbers).
- `--self-check` redirects the `[SPARSE] …` line TRELLIS.2 prints on import to stderr so stdout stays JSON.

Not preserved: nothing functional. Not testable without a GPU (left to the GPU test run): `/load`, `generate`, `bake`,
and a real `generate_pixal` (its subprocess handling was tested with a GPU-free stand-in interpreter).

# Environment notes

See `installer_notes` in both manifests. Short version: `envs/trellis2` is a micromamba env (`environment.yml`,
`requirements.txt`); `envs/trellis1` is a plain venv on top of trellis2's interpreter (`requirements.post.txt`);
`envs/pixal3d` is a micromamba env (`environment.pixal3d.yml`, `requirements.pixal3d.txt`). Source trees under
`ai3d/src` (`TRELLIS.2`, `CuMesh`, `FlexGEMM`, `Pixal3D`, `NAF-pixal`) are required; `o_voxel` is imported without its
`__init__` (no nvdiffrast), BiRefNet replaces RMBG-2.0, there is no flash_attn (xformers backends), Blender 4.2 lives
under `ai3d/tools`.
