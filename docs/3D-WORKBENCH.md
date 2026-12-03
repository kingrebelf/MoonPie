# 3D workbench: export, clean-up and parts

Every finished 3D model in the web Studio has a **workbench**. Open a model on the turntable and press
**Export & parts…**. Everything here runs on the server's CPU post-processing worker (`3d-post`), except PBR
textures, which are baked once on a GPU by the 3D worker and then reused.

## What you can do

| Section | Controls | What it does |
|---|---|---|
| Format | A tile with an icon per format | GLB, glTF (zipped), FBX, OBJ, USDZ, Blender (.blend), STL, PLY and the raw NumPy mesh. FBX and Blender only appear when the server has Blender installed. A format that cannot carry the chosen materials is greyed out, with the reason on hover. |
| Materials | Vertex colours, Baked texture, PBR materials; texture size 512, 1K, 2K or 4K | Vertex colours are quickest. A baked texture puts the colours into one image (meshes of at most 400,000 faces). PBR bakes colour, roughness and metal maps on a GPU; glTF and PLY cannot carry PBR. |
| Mesh | Face presets (Full, High, Game, Low), a face target, loose-debris removal, smooth shading | Decimates to the face target (100 to 5,000,000), drops loose bits smaller than the chosen share of the largest piece, and switches between smooth and faceted shading. |
| Placement | Pivot (as made, centre, bottom), up axis (Y or Z), height | Moves the origin, turns the model Z-up (OBJ, PLY and STL only; the other formats carry their own axis convention) and scales it to a height in model units (1 unit is 1 metre in most engines). Export only. |
| Parts | Detect parts (vehicle, by shape and colour, loose pieces), then per part: show or hide, colour, name | The parts are stored with the model. Hidden parts and colour changes apply to the exported file. **Clear parts** makes the model one piece again. |
| Preview | Preview these settings | Builds the mesh with the current settings and shows it next to the original, with its face, vertex and part counts and the share of the original faces it kept. A PBR preview waits for the GPU bake and is baked at 2K at most. |
| Download | File name, Export | Quick exports download at once. PBR bakes and Blender conversions run on the server first; the panel shows the queue message and the file arrives when it is ready. |

Gaussian splats are not offered: none of the installed 3D engines writes one. An imported legacy job that came with a
splat can still be downloaded through `POST /v1/jobs/{id}/export/gaussian`, but `GET /v1/engines` no longer lists it.

## API

The workbench uses the 3D routes of [API.md](API.md#generators):

- `POST /v1/jobs/{id}/preview` with BuildOptions answers a GLB and the headers `X-Mesh-Faces`, `X-Mesh-Vertices`,
  `X-Mesh-Parts` and `X-Mesh-Source-Faces`, or **202** `{"status": "baking", ...}` while a PBR bake runs (ask again).
- `POST /v1/jobs/{id}/export/{fmt}?filename=` with the same BuildOptions answers the file, or **202** with an export
  to poll at `GET /v1/exports/{id}` and fetch from `GET /v1/exports/{id}/download`.
- `POST /v1/jobs/{id}/segment` `{"method", "count"}`, `GET /v1/jobs/{id}/parts`, `DELETE /v1/jobs/{id}/parts`.

BuildOptions (all optional): `target_faces`, `remove_debris` (0 to 0.5), `smooth`, `texture` (`vertex`, `baked`,
`pbr`), `texture_size` (512, 1024, 2048, 4096), `part_state` (`{"<part id>": {"visible", "color": "#rrggbb", "name"}}`),
`pivot` (`keep`, `center`, `bottom`), `up_axis` (`Y`, `Z`) and `height`. The worker manifest
(`workers/3d/manifest.post.json`) holds the exact limits.

The server always says where the mesh, its parts and its PBR bake live. A request that sends `source_dir`,
`parts_dir` or `pbr_glb` has those fields dropped, so a caller can only ever work on their own models
(`apps/server/src/generators/build-options.ts`).

## Desktop app

The desktop Studio's gallery menu offers **Export as …** for every listed format, with the same icons and one-line
hints, and saves each file under the extension the server really sends (glTF arrives as a `.zip`). The full workbench
(materials, decimation, parts) is in the web Studio.
