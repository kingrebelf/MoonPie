# Media library and mass delete

Everything the Studio makes (pictures, cutouts, 3D models, sounds, songs, videos, avatar clips and speech) is a
*job* on the server. The media library is one place to see all of them at once, and to tidy up many at a time:
delete, star, tag, put into collections, or download as one zip.

- **Web app:** the **Library** page in the nav (under Create, next to Studio), and a **Select** button in every
  Studio gallery.
- **Desktop app:** a **Select** button in the Studio gallery (delete and star many at once).
- **API:** the routes below. The server code is `apps/server/src/generators/library.ts`.

Not to be confused with the *design gallery* (`/gallery`, owner only), which shows the app's own components.

## Selecting many at once

In any Studio gallery, or on the Library page, press **Select** (the list-with-ticks icon). Every result then shows
a round tick:

| Do this | To |
|---|---|
| Click a result | Pick it, or unpick it |
| Shift-click another | Pick everything between the two (or unpick, if the second was picked) |
| **Pick** menu | Pick all shown, the failed or cancelled ones, or the ones older than a day, a week, 30 days, 90 days or a year. Favourites are left out of the "older than" picks, so a clean-up never takes them by accident |
| Ctrl+A (Cmd+A) | Pick everything shown |
| Esc, or **Done** | Leave selection mode |

The bar at the bottom then offers:

| Button | What it does |
|---|---|
| **Star / Unstar** | Add to or remove from favourites |
| **Tag** | Add tags (short words you choose, like `keep` or `logo ideas`) or take tags off |
| **Collect** | Put them into a collection, or make a new one with them in it |
| **Take out** | (Inside a collection) take them out of it; they stay in the library |
| **Zip** | Download the finished ones as one zip. Each kind has its own folder, and `manifest.json` lists the prompt, model and date of every file |
| **Delete** | Delete them and their files from the server, after a confirmation that shows how many of each kind and roughly how much space it frees. Results still running are cancelled first when the switch says so (on by default); otherwise they are left alone |

Deleting cannot be undone. A deleted result also leaves every collection it was in.

## The Library page

One grid of everything, newest first, with a small kind badge on each tile. On the left: **Everything**,
**Favourites**, **Failed**, your **collections** and your **tags** (with counts). At the top: how many results there
are, the space they use on the server, favourites and collections.

Filters (they live in the address, so a view can be bookmarked):

- **Kind** chips (image, cutout, 3D, sound, music, video, avatar, voice), more than one at a time.
- **When**: today, the last 7 or 30 days, the last 12 months, older than 30 days, older than a year.
- **State**: finished, failed or cancelled, still running.
- **Search**: prompt, name and tags.
- **Sort**: newest, oldest, name, biggest first.
- **Only mine / Everyone** (the owner and admins): every account starts on Only mine; Everyone shows every account's
  results. The choice is remembered for the account, not kept in the address ([API.md](API.md#whose-jobs-a-list-shows)).

Clicking a tile opens its details: a preview, the prompt, tags you can edit, the collections it is in (tick boxes),
Download, Open in the Studio and Delete. **←** and **→** (or the arrows at the top of the details) go to the previous
and next result in the grid's order; past the last one shown, the next page is loaded first. A finished picture opens
**Full screen** in the same viewer as the Studio (zoom, pan, arrows through the pictures, star, download, delete);
closing it returns to the details of the picture you ended on.

**Collections** are named groups (like albums) with a colour and an icon. A result can be in several collections.
Deleting a collection keeps its results.

## Who can do what

- Everyone acts on their own results only. An admin can act on everybody's (and lists everybody's by default).
- A result of a kind the key or role has no scope for does not exist, as far as that caller is concerned: it comes
  back in `not_found`, never an error that says it is somebody else's.
- Collections are personal, admins included: nobody else sees or changes yours. Their owner is the signed-in user
  (`user:<id>`) or the API key (`key:<id>`).
- Tags belong to the result, so its owner and admins see them.
- Incognito results never get tags or collections, and the library listing of an incognito caller shows only that
  incognito session (see [INCOGNITO.md](INCOGNITO.md)).
- Every bulk delete is written to the audit log (`jobs.bulk_delete`, with the count and the first 50 ids).

## API

Scope: any generator scope (`images`, `3d`, `sound`, `video`, `avatar`, `voice`) opens the routes; the scope of a
result's kind is needed to act on it. Profiles `F` and `P`. The three bulk routes also exist on each studio page
listener (`/api/studio/v1/jobs/bulk-*`), limited to that studio's kinds and scope; collections and the listing do not.

### Bulk actions

| Method | Path | Body | Answer |
|---|---|---|---|
| POST | `/v1/jobs/bulk-delete` | `{"ids": [...], "cancel_active"?: true}` | `{"deleted", "not_found", "busy", "failed": [{id, message}], "freed_bytes"}` |
| POST | `/v1/jobs/bulk-update` | `{"ids", "favorite"?, "add_tags"?, "remove_tags"?}` | `{"updated", "not_found", "jobs"}` (the job objects, with `tags` and `collections`) |
| POST | `/v1/jobs/bulk-download` | `{"ids": [...]}` | `application/zip` (`Content-Disposition: attachment`) |

- `ids`: 1 to 500 job ids (300 for a download), duplicates ignored. Anything else is 422.
- `busy`: still queued or running. With `cancel_active: true` they are cancelled first and deleted when that worked.
- Tags: 1 to 40 characters, at most 20 per call, compared without case.
- A download includes finished results only (others are listed under `skipped` in `manifest.json`), holds at most
  512 MB of files (413 above that) and answers 404 when none of the ids has a file. It is streamed as it is made
  (no `Content-Length`); images, audio and video are stored, not compressed again. One download per key (or
  signed-in user) at a time: a second one while the first is still being sent answers 429 with `Retry-After`.

```bash
curl -s -X POST "$MP/v1/jobs/bulk-delete" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"ids": ["img_abc...", "mus_def..."], "cancel_active": true}'
# {"deleted":["img_abc...","mus_def..."],"not_found":[],"busy":[],"failed":[],"freed_bytes":5123456}

curl -s -X POST "$MP/v1/jobs/bulk-download" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"ids": ["img_abc...", "mus_def..."]}' -o results.zip
```

### The listing

`GET /v1/library` answers `{"total", "jobs"}`, each job object with `tags` and `collections` (ids of your
collections that hold it). Hidden helper jobs (thumbnails, exports) are never listed.

| Query | Meaning |
|---|---|
| `kind` | One kind or several, comma separated |
| `state` | `succeeded`, `failed` (failed or cancelled), `cancelled`, `active` |
| `q` | Text in the prompt, the name or a tag |
| `favorites=1` | Starred only |
| `tag` | Has this tag |
| `collection` | In this collection of yours (404 for any other) |
| `after`, `before` | Made at or after / before this time (epoch seconds) |
| `sort` | `newest` (default), `oldest`, `name`, `size` |
| `owner` | `me` (a session's default) or `all` (the owner and admins; an admin key's default). See [API.md](API.md#whose-jobs-a-list-shows) |
| `mine=1` | Older spelling of `owner=me` |
| `limit`, `offset` | 1 to 200 (default 60), and where to start |

`GET /v1/library/summary` answers the counts the page shows: `{"total", "kinds": {kind: n}, "favorites", "failed",
"bytes", "tags": [{tag, count}], "collections"}` (`owner` works here too), plus `owner` and `can_see_all`.

### Collections

| Method | Path | Body / answer |
|---|---|---|
| GET | `/v1/collections` | `{"collections": [{id, name, color, icon, count, cover_id, created_at, updated_at}]}` |
| POST | `/v1/collections` | `{"name", "color"?, "icon"?, "ids"?}`: 201 with the collection and `added` |
| PATCH | `/v1/collections/{id}` | `{"name"?, "color"?, "icon"?}` |
| DELETE | `/v1/collections/{id}` | Deletes the collection, not its results |
| POST | `/v1/collections/{id}/items` | `{"ids"}`: `{"added", "not_found"}` |
| POST | `/v1/collections/{id}/items/remove` | `{"ids"}`: `{"removed"}` |

Names are 1 to 60 characters and unique per owner (without case; 409 otherwise). At most 200 collections per owner.
`color` is one of `violet`, `blue`, `teal`, `green`, `amber`, `orange`, `rose`, `slate`; `icon` one of `folder`,
`star`, `heart`, `sparkles`, `image`, `music`, `box`, `film`, `mic`, `palette`, `camera`, `bookmark`.

## Storage

Migration 8 (`apps/server/src/db/migrations.ts`) adds three tables to the main database:

- `media_collections` (id, owner, name, colour, icon, times),
- `media_collection_items` (collection, job, when it was added),
- `media_tags` (job, tag).

Items and tags point at `jobs` with `ON DELETE CASCADE`, so they go away with the job however it is deleted (here,
one by one, or by the retention sweep). The migration only creates what is missing, so running it twice is harmless.

## Search by description

The search box here matches prompts, names and tags. To find results by what is in them ("blue robot with a watering
can"), use **By description** beside it: [Library Brain](LIBRARY-BRAIN.md).
