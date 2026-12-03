# Music studio: cover art

Every song can have cover art. A rough **draft** is painted automatically within seconds of asking for a song, so
there is always something to work from; it can then be **upgraded**, painted **new**, **modified** with a sentence,
replaced by an **upload**, or shared by several songs as an **album** with the title and artist written on it.
Every version is kept, and the one on show is marked as current.

The routes are in [API.md, Music](API.md#music); the settings are `generators.music_covers` in
[CONFIGURATION.md](CONFIGURATION.md). The code is `apps/server/src/generators/covers.ts`.

## How a draft is made

- When `POST /v1/music` is accepted (in the Studio, when you press Create), the takes of the request share one draft
  cover. In the Studio a draft is also painted as soon as "Write for me" has written the lyrics, and a few seconds
  after you stop typing a title and lyrics; the song request then uses that draft (`cover_job_id`) instead of
  painting another.
- The picture is a hidden job of the image model (FLUX.2 Klein 4B) at the lowest queue class (`batch`), so a cover
  never holds up songs, image requests or chat. Default draft quality `fast`: 512 × 512 px, 2 steps, about 1 to 2 s on
  a V100 when the image model is loaded.
- Two drafts, so the first never waits for anything: a template builds a prompt at once from the genre, a mood for
  the style, the lyrics' most repeated concrete words (chorus first) and an art direction picked by the seed, and
  that picture is on the card about a second later. Right behind it the language model reads the title, style and
  lyrics and answers one visual sentence (at batch priority, accounted to the song's owner, `prompt_timeout_s`
  default 8 s); its picture, with the same seed, replaces the template's when it is painted, unless another version
  was picked or uploaded meanwhile. When the model does not answer in time, is switched off (`llm_prompt: false`) or
  the caller has no `llm` scope, only the template's draft is made. The form's draft ("Write for me") goes straight
  to the language model (about 8 s). Every prompt asks for no text in the picture; each song gets its own random
  seed.
- On a server where the image model shares its GPU with the song model, the model's draft may wait until the song is
  done (batch priority: covers never hold up songs); the template's draft is usually painted before the song model
  takes the GPU.
- Needs the `images` scope as well as `sound`. A key without it, a request with `cover: false`, or a server with
  `generators.music_covers.auto: false` (unless the request says `cover: true`) gets no draft.
- Songs made from a song (edits, voice swaps, splits) show their parent's cover until they get one of their own.

## Changing a cover

`POST /v1/music/{id}/cover` with `action`:

| Action | What it does | Default quality |
|---|---|---|
| `upgrade` | The current picture (or `version`) is the reference of a bigger, longer pass with the same seed: same composition, more detail | `upgrade_quality` (`high`: 1536 px, 6 steps) |
| `new` | A fresh seed and prompt; `prompt` to give your own | `draft_quality` |
| `modify` | `instruction` ("make it night time", "add a neon sign") applied to the current picture (or `version`), at its size | `draft_quality` steps, the source's size |
| `draft` | Another draft, at batch priority | `draft_quality` |
| `upload` | `image` (base64, `data:` URL or multipart; PNG, JPEG or WebP, up to 16 MB, 64 to 8192 px) | — |
| `select` | Show `version` (a finished one) again | — |

`quality` (`tiny`, `fast`, `better`, `standard`, `high`) and `seed` may be sent with the painting actions. One cover
job per song at a time (409 while one is painting), and at most 6 covers of one account waiting or painting at once (429). Both takes of a request share their draft until one of them is
changed: a change applies to that song only. The history keeps the newest 40 versions.

## Albums

`POST /v1/music/albums` with `title`, `artist`, `song_ids` and `overlay` groups songs under one cover: `cover_from`
(a song id) shares that song's current cover, otherwise a new album cover is painted. With `overlay: true` the title
and artist are drawn on a dark band at the bottom of the picture (ffmpeg drawtext, DejaVu Sans) wherever it is shown
and in downloads. `POST /v1/music/albums/{id}/cover` takes the same actions as a song and applies them to every song
of the album. `PATCH` changes the title, artist, overlay, or `add` / `remove` songs; `DELETE` ungroups (the songs keep
their covers). Albums are stored with the songs (`meta.album`), not in a table of their own.

## Where covers show

- **Studio** (web): on each song card (a click opens the cover studio: versions, Upgrade, Modify, New cover, Upload
  my own, Make an album), in the queue while the song is made, above the player in the song's details, and as the
  draft under the title field. Settings under the Music form's advanced options: automatic drafts on or off, draft
  and upgrade quality (kept in the browser).
- **Library**: a song's card shows its cover instead of its waveform.
- **Desktop app**: on gallery tiles and above a song's player; "Upgrade cover" and "New cover" in a song's menu (the
  other actions are in the web Studio).
- **Downloads**: `GET /v1/jobs/{id}/audio?format=mp3|flac|m4a` embeds the current cover (ID3 APIC, FLAC picture
  block, MP4 `covr`, about 1000 px JPEG) with the title and, for album songs, album and artist tags. `format=m4a`
  (AAC 256 kb/s) is for songs only. `cover=0` leaves the picture out. WAV and OGG carry no picture.
- **API**: a song's job object has `cover` (`current`, `pending`, `url`, `thumb_url`, `versions_count`, `album`).
  `GET /v1/music/{id}/cover?size=&version=&download=1` is the picture (PNG, or a JPEG at `size` px);
  `GET /v1/music/{id}/cover/versions` lists every version.

## Storage

A painted cover is a hidden `image` job (`meta.cover_of` lists its songs, `meta.keep` keeps it from the utility
retention sweep, `parent_id` is its first song); it is not listed in the image gallery. Deleting a song deletes the
covers only it used; a cover shared with another song moves to that song. Uploads, scaled copies and overlaid copies
are files next to their source. A form draft that no song used is swept with other utility jobs after
`generators.retention.utility_hours`.
