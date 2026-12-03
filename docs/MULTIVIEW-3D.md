# One picture, several views, a better 3D model

TRELLIS.2 makes a model from one picture, but it has to guess what the back and the sides look like. It does much
better when it gets several views of the same object. Most people only have one picture, so the 3D studio can draw the
other views first.

## How to use it

1. Open the **3D** studio (web app or desktop app) and pick the **TRELLIS.2** engine (Pixal3D takes one picture only,
   so the option is hidden there).
2. Drop **one** picture of the object, or pick one from the gallery.
3. Switch on **Make side and back views first**.
4. Choose which views to make: **Side** and **Back** are on by default; **3/4** (front-right corner) helps rounded
   objects, **Other side** helps objects that are not the same on both sides.
5. Optionally say in a few words **what it is** ("red leather armchair"). It helps the image model keep the object right.
6. For an upload, switch on **My picture already has no background** only if it is a cut-out already (it is off, so
   an ordinary photo gets its background removed). A gallery picture says so itself (a cut-out does).
7. Press **Make 2 views** (the count follows your choice). Each view appears as a tile while it is being drawn.
8. Check each view:
   - **Keep** uses it for the model.
   - **Again** draws it again with a new seed (the tile shows `#2`, `#3`, ...).
   - **Drop** leaves it out. A dropped view can be kept again later.
   - **Keep all** keeps every finished view at once; **Start over** throws the views away.
9. When nothing is still being drawn or waiting for a decision, press **Make 3D model from N pictures**. The backgrounds
   are removed (a small bar shows progress) and the model is queued like any other 3D job.

Detail, seed, variations, smooth shading, engine settings and the name in the form apply to the final model as usual.

## What happens behind the scenes

The chain runs in the app over routes that already exist, so there is no new server route and every key scope, owner
check, rate limit and incognito session applies exactly as for the normal forms:

| Step | Route | Scope | What it does |
|---|---|---|---|
| Draw each view | `POST /v1/images/generations` with the picture in `reference_image_ids` (gallery) or `reference_images_base64` (upload) | `images` | FLUX.2 Klein reference editing, 4 steps, 1024 x 1024, one job per view, a seed per view and attempt |
| Follow it | `GET /v1/jobs/{id}` every 1.5 s | any | Progress on the tile; gives up after 15 minutes |
| Remove backgrounds | `POST /v1/images/cutout` for every kept view, and for the front picture unless it is already a cut-out | `images` | The edit model paints a white background; TRELLIS.2 needs a transparent or black one |
| Make the model | `POST /v1/assets` with `images_base64` (front first, then side, back, 3/4, other side) and `mode: "multidiffusion"` | `3d` | Every view guides every denoising step (slower than one picture, roughly N times the sampling time) |

So the API key or account needs both the `images` and the `3d` scope. The drawn views and the cut-outs are ordinary
image and cutout jobs: they show up in the gallery and can be deleted like any other picture.

The prompt for each view asks for "the exact same object as in the reference picture", seen from the chosen side,
with the same shape, colours and materials, on a plain white background. The shared code is in
`packages/shared/src/multiview.ts`; the web form is `apps/web/src/pages/studio/multiview3d.tsx` and the desktop one
`apps/desktop/src/renderer/screens/studio/multiview.tsx`.

## Tips

- Start from a clear, centred picture of the whole object. A front or slightly angled front view works best.
- If a view shows a different object (extra parts, wrong colour), press **Again** or drop it: a wrong view hurts the
  model more than a missing one.
- Leaving the form stops the app following the views, but the server still finishes them; they stay in the gallery.

## Limits

- At most 8 pictures go to TRELLIS.2, so 1 front picture plus up to 4 drawn views is well within it.
- The image model has no idea of exact camera angles; the views are its best guess. TRELLIS.2 does not use camera
  poses either, so small angle errors matter less than consistent details.
