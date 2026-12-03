# Compare grids

A compare grid makes several versions of the same request side by side, so you can see what a setting does and keep
the best one. You pick one or two things to compare (the **axes**) and their values; Moon-Pie makes one job per
cell through the normal queue and shows the results as a labelled grid.

Works in the **Image**, **Sound** and **Video** studios of the web UI and of the desktop app, and through the API
(`/v1/sweeps`).

## In the Studio

1. Fill in the form as usual (prompt, size, length, references...).
2. Switch on **Compare mode** (the grid icon, under the main settings). The "Variations" choice is hidden: the grid
   replaces it.
3. Pick what the **columns** compare and type the values. Optional: **Add rows** to compare a second setting.
4. The small grid picture shows how many cells you will get (for example `4 × 2 = 8`). Press **Compare 8 images**.
5. The grid opens. Cells fill in as they finish; each one shows its label (`seed 7 · steps 4`).
6. Press **Keep** on the cells you like, then **Keep 2, delete 6 others**. Or **Delete whole grid**.

You can reopen a grid later from **Recent grids** inside the Compare panel. Every cell is also an ordinary job: it is
in the queue while it runs and in the gallery when it is done, named `Compare · <label>` (or `<your name> · <label>`).

| What you can compare | Image | Sound | Video | How to type the values |
|---|---|---|---|---|
| Seed | yes | yes | yes | `7, 42, 1234` or a range `1-4`; the dice button fills in four random seeds, the list button counts up from the form's seed |
| Prompt | yes | yes | yes | One prompt per line |
| Steps | 1 to 12 | 1 to 150 | 2 to 30 | `2, 4, 8` |
| Guidance | no (the image model is distilled) | 1 to 12 (CFG) | 1 to 8 | `2, 4, 7` |

Limits: at most 16 cells per grid, 16 values per axis, two axes, and the two axes must compare different things.

When seed is not one of the axes, every cell uses the **same seed** (the form's seed, or one random seed picked for
the whole grid), so the only difference between cells is what you are comparing.

## Fair use of the queue

A grid can add up to 16 jobs at once, so it is held back a little so it never crowds out other people:

- **Lower priority.** Cells run at the `standard` queue class at best, never `interactive`. A single job sent by
  anyone goes ahead of waiting grid cells. (A key whose ceiling is `batch` stays at `batch`.)
- **A cap per person.** One caller (an API key or a signed-in user) may have at most **16 compare cells** waiting or
  running at once, over all their grids. More answers 429 `rate_limited` ("you have N compare cells waiting...").
  Single jobs do not count towards it. The count covers grids made since the server last started.
- **All or nothing.** The whole grid is checked against the daily job quota of the key and the kind's queue limit
  (`generators.max_active`, for example 12 images) before the first cell is queued. If it does not fit, nothing is
  queued and the answer is 429. If one cell is refused half-way (for example a reference picture is unreadable), the
  cells already made are cancelled and deleted.

The per-kind queue fairness of the GPU pool (per key, per class) applies to every cell as to any other job.

## API

Scope: the scope of the grid's kind (`images`, `sound`, `video`). On the `full` and `public-api` listeners any of the
three opens the routes; each request is then checked against the grid's own kind (403 `scope_denied` otherwise). A
non-admin caller sees and changes only their own grids; another caller's grid answers 404, never 403.

| Method | Path | What it does |
|---|---|---|
| POST | `/v1/sweeps` | Queue a grid. 202 with the grid and its jobs |
| GET | `/v1/sweeps?kind=&limit=` | Your grids, newest first (at most 50; default 20) |
| GET | `/v1/sweeps/{id}` | One grid: its axes and its cells with their job objects |
| POST | `/v1/sweeps/{id}/keep` | `{"keep": ["img_...", ...]}`: keep those cells, delete every other cell |
| DELETE | `/v1/sweeps/{id}` | Delete every cell of the grid |

A single-studio listener (`studio:images`, `studio:sound`, `studio:video`) serves the same routes under
`/api/studio/v1/sweeps`, for its own kind only.

### Create

```bash
curl -s "$MOONPIE_URL/v1/sweeps" -H "Authorization: Bearer $MOONPIE_KEY" -H 'Content-Type: application/json' -d '{
  "kind": "image",
  "request": {"prompt": "a lighthouse at dusk", "width": 1024, "height": 1024},
  "axes": [
    {"param": "seed", "values": [7, 42, 1234, 99]},
    {"param": "steps", "values": [2, 4]}
  ]
}'
```

- `kind`: `image`, `sound` or `video`.
- `request`: the ordinary create request of that kind (`POST /v1/images/generations`, `/v1/sounds`, `/v1/videos`),
  checked by the same code with the same messages. `variations` is ignored (always one job per cell). `name`, when
  given, prefixes each cell's name.
- `axes`: one or two `{"param", "values"}`. `param` is `seed`, `prompt`, `steps` or `guidance` (`guidance` sets
  `cfg_scale` of a sound and `guidance` of a video). The first axis is the columns, the second the rows. Values are
  checked against the kind's own limits (422 `invalid_request` with a plain sentence otherwise).

The answer (202, `Location: /v1/sweeps/{id}`) is the grid (as `GET /v1/sweeps/{id}`) plus `ids` and `jobs`, the
created job objects, so a client can follow them like any job (`/v1/jobs/{id}/events`).

### The grid object

```json
{
  "id": "swp_...",
  "kind": "image",
  "axes": [{"param": "seed", "values": [7, 42]}, {"param": "steps", "values": [2, 4]}],
  "created_at": 1795849460.4,
  "planned": 4,
  "finished": 1,
  "cells": [
    {"index": 0, "x": 0, "y": 0, "label": "seed 7 · steps 2", "job": {"id": "img_...", "state": "succeeded", "...": "..."}}
  ]
}
```

`x` is the column (index into the first axis' values), `y` the row (0 with one axis). Cells that were deleted are
left out, so `cells` can be shorter than `planned`. A grid with no cell left answers 404.

Each cell job also carries its place: the job's stored `meta.sweep` (`id`, `index`, `x`, `y`, `axes`). The job
routes are unchanged.

### Keep and delete

`POST /v1/sweeps/{id}/keep` and `DELETE /v1/sweeps/{id}` answer
`{"kept": [...], "deleted": [...], "cancelled": [...]}`. A cell that was still waiting or running is cancelled and
then deleted once it has stopped (`cancelled`). `keep` may list at most 16 job ids, all cells of this grid (422
otherwise).

### Incognito

With `X-MoonPie-Incognito` the cells are incognito jobs like any other (docs/INCOGNITO.md). `GET /v1/sweeps` with the
header lists the grids of that incognito session only; without it, only library grids.

## Where the code is

| Part | File |
|---|---|
| Axes, limits, cell planning (shared by server, web and desktop) | `packages/shared/src/sweeps.ts` |
| Server routes and service | `apps/server/src/generators/sweep.ts` |
| Web UI (panel, grid dialog, recent grids) | `apps/web/src/pages/studio/compare.tsx`, `compare.css` |
| Web client and in-app mock | `apps/web/src/api/endpoints/sweeps.ts`, `apps/web/src/api/mock/routes-sweeps.ts` |
| Desktop (IPC `studio.sweepCreate`, `studio.sweeps`, `studio.sweep`, `studio.sweepKeep`) | `apps/desktop/src/main/studio.ts`, `apps/desktop/src/renderer/screens/studio/compare.tsx` |
| Tests | `apps/server/test/generators/sweep.test.ts`, `apps/web/test/studio/compare.test.ts`, `apps/desktop/test/studio-compare.test.ts` |
