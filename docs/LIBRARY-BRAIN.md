# Library Brain

Library Brain lets you find anything you made by describing it. Type "blue robot with a watering can", "that sad piano
song" or "the clip where the door opens" and get pictures, cut-outs, 3D models, videos, songs, sounds and speech at
once, including results whose prompt never contained those words.

It lives in **Workflows → Library Brain** (`/workflows/library-brain`). In the Library, **By description** next to the
search box carries what you typed over to it.

## How it learns what is in your Library

Two things happen in the background.

1. **Words, at once.** Every finished result is indexed by the words it already has: its prompt, its name, the text of
   speech, the lyrics of a song, your tags. This costs no GPU time, and a new result is searchable straight away.
2. **Looking, in idle moments.** A vision model is shown each result and writes one or two sentences and a few tags.

| Kind | What the model is given | Shown as |
|---|---|---|
| Picture, cut-out | The picture, scaled down | seen in the picture |
| Video, avatar video | A sheet of four frames spread over the clip (the poster if frames cannot be cut) | seen in video frames |
| 3D model | Its saved preview render, else its input picture | seen in its preview |
| Song | Style and lyrics; a song with vocals and no lyrics is transcribed first (whisper, on the voice worker) | read from its words |
| Speech | The text that is spoken | read from its words |
| Sound effect | Its prompt | read from its words |

The counter at the top of the page says how far it has got ("1,204 of 1,260 looked at") and what it is doing.

### It only works when nobody else needs the model

Every look is one short request in the `batch` class, on behalf of the result's owner, one at a time. By default the
indexer works only while its model is **already in memory and has a free slot**: it never makes the pool load a
model and never queues behind people. When the model is not loaded or is busy, the page says "waiting for the model".

The model is `generators.library_brain.model`; when that is empty, the default chat model if it has vision, else the
first model that has. Without any vision model, pictures are found only by their prompts, names and tags.

## Searching

Search reads descriptions, tags (yours and the indexer's), prompts, names and words together, in a full-text index
with a stemmer: "robots" finds "robot", "watering" finds "watered". A search of one or two words needs all of them; a
longer description needs at least half of its words, and results that match more of them come first.

Under each result is the reason it matched: `seen in the picture`, `tag: watering can`, `your tag: …`,
`lyrics mention it`, `heard in the speech`, `in its prompt`, `in its name`.

The chips above the results narrow them to one kind. Click a tag on the left to browse everything that carries it.

### By meaning (optional)

Without an embeddings model, search goes by words. That is already a big step up from searching prompts, because the
descriptions say what is in the picture.

If you install an embeddings model, turn `embeddings` on for it in Models and name it in
`generators.library_brain.embeddings`, each description is also embedded when its result is looked at, and a search
embeds your query. "Beacon on the coast" then finds a lighthouse, marked `close in meaning`. Results looked at before
the setting was made get their vector when they are looked at again (**Look again**, or *Forget what it wrote* to
redo everything).

## More like this

Open a result and the drawer shows **More like this**. Without embeddings, likeness is shared tags (by stem), shared
description words and, for pictures, how alike they look. With embeddings, the vectors count for half.

## What it wrote is yours to change

Open a result to see its description and tags.

- **Edit** or **Delete** the description. A description you wrote is never overwritten.
- Tags the indexer added are drawn with a dashed outline. The tick **keeps** one as your own tag; the cross
  **removes** it, and it is not added to that result again.
- Your own tags are never changed or removed by the indexer.
- **Look again** asks the model once more, now, even if it is not loaded.

## Suggestions

- **Collections.** A tag on five or more of your results (`collection_min`) suggests a collection: "Robots, 14".
  **Make** creates an ordinary Library collection with those results; the cross dismisses the suggestion for good.
- **Near-duplicates.** Pictures that look the same (a perceptual fingerprint, computed on the CPU) are grouped for
  review. Nothing is deleted for you.
- **Reel.** **Cut it** makes a short video of your starred pictures and videos (this week's first) with a starred
  song under it, or a small built-in tune. It is cut on the CPU with ffmpeg. Switch on *Cut a reel of my starred
  results each week* to get one by itself.

## Privacy

Everything stays on this server. A search only ever reads your own Library, and results belong to whoever made them.

- **Incognito results are never looked at or indexed.** They have no entry in the Library.
- **Let the model look at my results** is a switch per account, on the page. Off: nothing of yours is sent to a model;
  search still reads your prompts, names, words and tags.
- **Forget what it wrote** (the eye menu) deletes every description and tag the indexer wrote for your results.
- The owner can turn looking off for everyone (`generators.library_brain.look`) or the whole feature off
  (`generators.library_brain.enabled`).

## Settings

Under `generators.library_brain` ([CONFIGURATION.md](CONFIGURATION.md#generators)):

| Setting | Default | What |
|---|---|---|
| `enabled` | `true` | Index the Library at all |
| `look` | `true` | Let a model describe and tag results |
| `model` | `null` | The model that looks (null: the default model if it sees pictures, else the first that does) |
| `only_when_loaded` | `true` | Never load a model for indexing; wait for a free slot |
| `concurrency` | `1` | Results looked at at once |
| `interval_s`, `per_pass` | `30`, `8` | A pass every 30 s, at most 8 results per pass (about a thousand an hour when idle) |
| `max_attempts` | `2` | Tries before a result is marked as failed |
| `image_px` | `768` | Longest side of the picture sent to the model |
| `embeddings` | `null` | Optional embeddings model for search by meaning |
| `collection_min` | `5` | Results a tag needs to suggest a collection |
| `reel.enabled`, `reel.seconds`, `reel.max_items` | `true`, `30`, `10` | The reel |

## API

All routes need a generator scope (`images`, `3d`, `sound`, `video`, `avatar` or `voice`) and read the caller's own
Library. They answer `409` to an incognito request and `503` when the feature is off.

| Route | What |
|---|---|
| `GET /v1/library/brain/status` | `total`, `looked`, `failed`, `state` (`indexing`, `idle`, `waiting`, `off`), `note`, `model`, `model_loaded`, `meaning`, `mine`, `weekly_reel`, and `tags` with counts |
| `PATCH /v1/library/brain/prefs` | `mine` (let the model look at my results), `weekly_reel` |
| `GET /v1/library/brain/search?q=&kind=&limit=` | `results`: each with `job` (the Library job object), `item`, `why` (`kind`, `text`) and `score`; `total`, `kinds`, `mode` (`words` or `meaning`) |
| `GET /v1/library/brain/items/{id}` | What is known about a result: `state`, `description`, `description_by`, `source`, `auto_tags`, `heard` |
| `GET /v1/library/brain/items/{id}/similar?limit=` | More like this |
| `POST /v1/library/brain/items/{id}/look` | Look at it now |
| `PUT`, `DELETE /v1/library/brain/items/{id}/description` | Write (`description`) or clear the description |
| `DELETE /v1/library/brain/items/{id}/tags/{tag}` | Remove a tag the indexer added |
| `POST /v1/library/brain/items/{id}/tags/{tag}/keep` | Make it one of your own tags |
| `GET /v1/library/brain/suggestions` | `collections`, `duplicates`, `duplicate_count`, `reel` |
| `POST /v1/library/brain/suggestions/collection` | `tag` (and optional `name`): make the collection. `201` with the collection |
| `POST /v1/library/brain/suggestions/dismiss` | `key` of a suggestion |
| `POST /v1/library/brain/forget` | Delete everything the indexer wrote about your results |
| `GET`, `POST /v1/library/brain/reel` | The reel's state; start cutting one (`202`) |
| `GET /v1/library/brain/reel/video` | The reel (MP4) |

## How it is built

`apps/server/src/generators/brain.ts` is the indexer, the search and the routes; `brain-media.ts` is the ffmpeg side
(the picture shown to the model, fingerprints, the reel). The pure parts (reading the model's answer, stemming,
likeness, fingerprints) are in `packages/shared/src/library-brain.ts`, shared with the web UI. The index is an SQLite
FTS5 table (`brain_fts`, `porter unicode61`) beside `brain_items`, `brain_tags`, `brain_removed_tags`,
`brain_vectors`, `brain_prefs` and `brain_dismissed`; the service creates them when it starts. Rows of deleted
results are removed on the next pass.
