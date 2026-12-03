# Prop Shop

Describe a set of props and get a pack of matching, game-ready 3D models.

You write one sentence, for example "twelve props for an abandoned subway station, chunky low-poly, muted colours".
You get a style card and a sheet of concept pictures in one look. You approve the ones you want and paint any again.
The approved ones are then cut out, turned into 3D models and exported as a background job, and you download one zip.

Where it lives: `apps/server/src/propshop/` (server), `apps/web/src/pages/workflows/prop-shop/` (the page) and
`packages/shared/src/prop-shop.ts` (shapes, prompts, the planner's instructions).

## How to use it

1. Open **Workflows → Prop Shop**.
2. Write what you need. Say how many, what for, and the look. Optionally give a style sentence of your own, or
   switch on **I will write the list myself** and type one prop per line.
3. Press **Make concepts**. The language model writes the list (a name, a short description and a real-world height
   for each prop) and one style sentence. The image model paints one reference picture in that style, then a concept
   for every prop from that same reference, so the set matches. A concept takes a few seconds.
4. Review the sheet:
   - Untick a prop you do not want.
   - **Again** paints that concept again with a new seed.
   - The pencil edits the name, the description and the height. **Save and paint again** uses the new description.
   - **Change the style** paints the reference and every concept again.
   - **Add a prop** adds one more.
5. Choose the **Pack settings**:

   | Setting | Choices |
   |---|---|
   | Mesh | Low (3,000 faces), **Game** (8,000), High (30,000) |
   | Formats | GLB always; FBX, OBJ and STL if you tick them |
   | Materials | **Colour, 1K texture**; PBR baked on the GPU; vertex colours |
   | Draw side and back views first | Off by default. Better backs, about three times slower ([MULTIVIEW-3D.md](MULTIVIEW-3D.md)) |
   | When | **Now**, or **Tonight** (waits for `night_start`) |

6. Press **Build pack**. Each approved prop goes through: background removal → (side and back views) → TRELLIS.2 →
   workbench export. The export reduces the mesh to the face target, removes loose debris, puts the pivot at the
   bottom, scales the model to the prop's height and keeps Y up. The page shows "7 of 12 built" and each tile's step.
   You can close the page; the build goes on.
7. Click a built tile to turn its model. Press **Download pack**.

A prop that fails does not stop the pack: its tile says why and offers **Build again**. **Stop the build** keeps what
is already built. You can approve more props later and press Build pack again; only the new ones are made.

## What is in the zip

```
models/crate.glb            one file per prop and format
models/crate.fbx
icons/crate.png             the concept with a transparent background
concepts/crate.png          the concept as painted
pack.json                   title, style, palette, settings, and per prop: name, height_m, faces, files
LICENCES.txt                which models made the files, and what to check before selling them
README.txt                  how to import into Godot, Unity, Unreal and Blender
```

Sizes are in metres, Y is up, and the pivot is at the bottom centre.

The concepts and the 3D jobs are ordinary results: they are in your Library, in a collection named
`Props: <pack title>`. Deleting a pack removes its exported files; the Library results stay.

## Licences

TRELLIS.2 uses DINOv3 image features, and the DINOv3 licence has conditions of its own
([MODELS.md](MODELS.md)). `LICENCES.txt` in every pack says so: **check the DINOv3 licence before you sell a pack
or ship it in a commercial product**. Generated meshes suit props and background dressing. They are not rigged.

## How it runs

- **Queue class.** Concept pictures run in your own class, because you are waiting for them. Everything of the build
  (cut-outs, extra views, 3D, exports, PBR bakes) asks for the `batch` class, so it waits behind everybody else's
  work and never pushes a person out of the queue.
- **One prop at a time.** TRELLIS.2 makes one model at a time on its GPU. A dozen props is tens of minutes, more with
  extra views. `max_packs_building` (1) packs build at once on the whole server; others wait their turn.
- **Tonight.** A "Tonight" build waits until `night_start` (22:00, server time) and starts only before `night_end`
  (06:00). Once started it keeps going. Pressed during the night, it starts at once.
- **Your quota.** Every step is an ordinary job of yours, submitted through the same code as the Studio: scopes,
  daily job quota, queue limits (`generators.max_active`) and usage records apply unchanged. When a queue is full the
  pack waits for room.
- **Restarts.** A pack's state is in the database (`prop_packs`). After a restart every unfinished pack is picked up
  where it was; jobs that had been submitted are waited for, not submitted again.
- **Scopes.** The routes need `3d`. Painting needs `images` too. The planner needs `llm`; without it, write the list
  yourself.

## Settings

`generators.prop_shop.*`, applied at once ([CONFIGURATION.md](CONFIGURATION.md)):

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Let packs be started. |
| `max_props` | 16 | Most props in one pack. |
| `max_packs_building` | 1 | Packs building at once on the server. |
| `max_packs_per_owner` | 30 | Packs one user or key may keep. |
| `planner_model` | `null` | The language model that writes the list. Null: the default model. |
| `concept_size` | 1024 | Width and height of a concept picture. |
| `night_start`, `night_end` | `22:00`, `06:00` | The night window of "Tonight" builds, server time. |
| `step_timeout_min` | 180 | Minutes a prop may wait for and spend in one step before it is marked failed. |

## Routes

Profile `full`, scope `3d`. A pack you may not see answers 404. Shapes: `packages/shared/src/prop-shop.ts`.

| Method | Path | |
|---|---|---|
| GET | `/api/prop-shop/info` | Limits, presets, formats, what is missing here. |
| GET, POST | `/api/prop-shop/packs` | List; start a pack: `{prompt, count?, style?, props?: [{name, description?, height_m?}]}` → 202. |
| GET, PATCH, DELETE | `/api/prop-shop/packs/{id}` | The pack with every prop; rename; delete. |
| POST | `/api/prop-shop/packs/{id}/restyle` | `{style}`: paint everything again. |
| POST | `/api/prop-shop/packs/{id}/items` | Add a prop. |
| PATCH, DELETE | `/api/prop-shop/packs/{id}/items/{n}` | `{approved?, name?, description?, height_m?}`; remove. |
| POST | `/api/prop-shop/packs/{id}/items/{n}/reroll` | Paint one concept again (`{description?}`). |
| POST | `/api/prop-shop/packs/{id}/items/{n}/rebuild` | Build a failed prop again. |
| GET | `/api/prop-shop/packs/{id}/items/{n}/picture`, `…/reference` | Small pictures for the sheet. |
| GET | `/api/prop-shop/packs/{id}/items/{n}/model` | The built GLB. |
| POST | `/api/prop-shop/packs/{id}/build` | `{preset?, formats?, material?, multiview?, start?}` → 202. |
| POST | `/api/prop-shop/packs/{id}/cancel` | Stop painting or building. |
| GET | `/api/prop-shop/packs/{id}/download` | The zip. |

```sh
curl -s -X POST http://127.0.0.1:7700/api/prop-shop/packs -H "Authorization: Bearer $MOONPIE_KEY" -H 'Content-Type: application/json' \
  -d '{"prompt": "twelve props for an abandoned subway station, chunky low-poly, muted colours"}'
```

Pack states: `planning` → `concepts` → `review` → (`waiting` →) `building` → `done`, or `failed` / `cancelled`.

## Not built, and not measured

- A matching **sound** and engine-specific zip layouts for each prop, a print-ready "watertight with a flat base"
  pass, and the vision check that compares each model with its concept. The proposal lists these after the first
  version.
- The pipeline was tested end to end with the stand-in workers (`apps/server/test/propshop/propshop.test.ts`). It
  has **not** run on the real image, cut-out and 3D models from this code. Times above are the proposal's
  estimates. The PBR material and the extra views use code paths that have had little real use.
