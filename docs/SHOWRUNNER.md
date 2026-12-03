# Showrunner: a paragraph in, a short film out

Write a premise, pick a length, a look and a cast. Showrunner writes a storyboard you can edit, then makes every shot
(a picture, a moving clip, the narration, a score, sounds) and assembles them on a timeline into one film that you
can nudge and export. It is a workflow: **Workflows > Showrunner** (`/workflows/showrunner`). Its card has a short
video that shows it.

## In the app

1. **New film.** Write the premise (a sentence or a paragraph). Choose:
   - **Length**: 30 s, 60 s or 2 min. A film is planned at one shot every five seconds (6, 12 or 24 shots).
   - **Shots**: *Moving shots* (every shot animated by the video model) or *Animatic* (a slow pan and zoom over each
     picture: no video model, done in minutes).
   - **Shape** (wide, tall, square) and **resolution** (480p, 720p).
   - **Look**: the style every picture ends with ("gouache storybook"). **Score**: a line describing instrumental
     music ("slow piano, sea wind"); leave it empty and the storyboard suggests one.
   - **Cast**: up to four characters from [Cast](CAST.md). Their pictures keep them looking the same in every shot.
   - **Narrator**: a cast character (its voice and usual mood), any voice of the voice library, or the default voice.
2. **The storyboard appears.** One card per shot: the line the narrator says, the picture (drawn at once, a few
   seconds each), and under *picture and camera* the picture prompt, the camera note, an optional sound and who is in
   the shot. Edit any line (saved when you leave the field), reorder, add or delete shots, **Redo picture**. A picture
   whose prompt changed is marked out of date until it is drawn again.
3. **Roll camera.** Each shot's line is spoken, its picture is animated by the video model, the score is composed
   and the sounds are made. Shots show *in the queue*, *filming 40%*, *filmed*. A shot whose line is longer than one
   clip (5 s) is filmed as a clip and its smooth continuation. Everything runs in the **batch** queue class, so
   interactive work always goes first; you can close the page.
   - **Tonight** starts filming at the hour you pick (22:00 to 01:00): start it at bedtime, watch it at breakfast.
   - **Stop** keeps what was made; **Carry on** makes only what is missing.
   - **Preview animatic** (at the storyboard, or after a stop) assembles what there is: shots without a clip pan
     over their picture.
4. **The timeline.** Four tracks: picture, narration, score, sound. Click a shot to:
   - **swap its take** (**New take** films the shot again; the new take goes on the timeline when it is done, the old
     ones stay to choose from);
   - **move its cut**: *Hold the cut* makes the shot longer or shorter (never shorter than its line), *Start into the
     clip* skips the beginning of the clip;
   - set the **levels** of narration, score and sound, **lower the music under the voice**, the **cross-fade** between
     shots (0 = hard cuts) and **subtitles in the picture**.
   Then **Export again**: a nudge re-renders only the shots that changed, usually in seconds.
5. **The film** is a video in your library (named after the film), with a subtitles file (`.srt`) beside it. Export
   again replaces the previous cut, unless you marked that one a favourite.

### What happens when something is missing or fails

- No language model for your account (no `llm` scope) or no answer: the storyboard is made from your own sentences.
- No video model: moving shots are refused with a pointer to the animatic, which needs only pictures.
- No voice, sound or music model (or scope): the film is made without narration, sounds or score, and says so.
- A clip that fails is tried again (`auto_retakes`); if it still fails the shot is shown as a pan over its picture.
  A continuation that fails leaves the shot with its first clip, last frame held.
- A picture that cannot be drawn stops the film with a message: change the prompt, draw it again, roll again.
- A daily job quota that runs out stops the film; **Carry on** continues the next day.
- A restart of the server: films in the making carry on by themselves.

Every such thing is noted on the film's page.

### Dailies check (optional)

With `generators.showrunner.dailies_check` on, the vision model looks at a few frames of every finished clip, next
to the shot's description. A clip it calls broken (a melting picture, black frames) is filmed once more, and the take
it accepts goes on the timeline; its verdict is shown on the take. Off by default.

## Time and GPUs

- Pictures, narration, sounds and the score are minutes in total.
- Clips are the slow part: one 5 second 480p clip takes minutes on a pair of V100s (measure a warm one and put it in
  `generators.showrunner.clip_minutes`; the page multiplies it by the clips left). Twelve shots are therefore one to
  two hours; 24 shots a night job.
- Video jobs wait for a GPU pair (the pool's `pairs`); a film queues at most `video_window` clips (default 4) and
  adds the next as each finishes.
- Assembling is ffmpeg on the CPU (`assemble_threads`, default 4): no worker, no GPU.

## API

Scope `video`. Narration also needs `voice`, score and sounds `sound`, pictures `images`, a written storyboard `llm`
(each is skipped, with a note, for a caller without it; pictures cannot be skipped). On the main API and the public
API listener. Types: `packages/shared/src/showrunner.ts`. Server: `apps/server/src/showrunner/`.

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/films` | `{object: "list", data: [summary], limit}`: your films, newest first |
| POST | `/v1/films` | Create: `premise` (required), `title`, `length` (30, 60, 120), `style`, `score`, `mode` (`film`, `animatic`), `aspect` (`16:9`, `9:16`, `1:1`), `resolution` (`480p`, `720p`), `cast` (character ids, at most 4), `narrator` (`{character}` or `{voice, engine?, preset?, speed?}`), `pictures` (draw the pictures at once; default true). 201 with `status: "writing"`; the storyboard arrives in the background |
| GET | `/v1/films/{id}` | The film: storyboard, what is made, timeline, progress, the cut |
| PATCH | `/v1/films/{id}` | `title`, `style`, `score`, `mode`, `aspect`, `resolution`, `cast`, `narrator`, `shots` (the whole storyboard in order; a shot's `id` keeps what was made for it, shots left out are removed) and `mix`. Storyboard changes are refused (409) while the film is made; `mix` and a shot's `hold`, `offset` and `take` can change any time |
| DELETE | `/v1/films/{id}` | Stop it and delete the film and its folder (the finished video stays in the library) |
| POST | `/v1/films/{id}/storyboard` | Write the storyboard again: `{"premise"?, "length"?}` (pictures and takes are dropped) |
| POST | `/v1/films/{id}/roll` | Roll camera: `{"start_at"? (seconds since 1970, at most a week ahead), "mode"?}`. 202; makes only what is missing or out of date |
| POST | `/v1/films/{id}/cancel` | Stop (or un-schedule). What was made is kept |
| POST | `/v1/films/{id}/assemble` | Cut the film from what there is. 202; `status` goes `assembling`, then `done` |
| POST | `/v1/films/{id}/shots/{shot}/picture` | Draw the shot's picture again (at your own priority). 202 |
| POST | `/v1/films/{id}/shots/{shot}/retake` | Film the shot again. 202; the film assembles itself again when the take is done |
| GET | `/v1/films/{id}/shots/{shot}/picture`, `.../voice`, `.../sound`, `.../takes/{n}` | The shot's picture (PNG), line (WAV), sound (WAV) and takes (MP4: the take's first clip) |
| GET | `/v1/films/{id}/music`, `/v1/films/{id}/subtitles` | The score (WAV) and the subtitles of the last cut (SubRip) |

The film object, shortened:

```json
{
  "id": "film_k2m8x0q4z7ab", "object": "film", "title": "The Lighthouse Keeper's Robot", "status": "filming",
  "length": 60, "mode": "film", "aspect": "16:9", "resolution": "480p", "style": "gouache storybook",
  "score": "slow piano, sea wind", "narrator": { "character": "cast_..." }, "narrator_name": "Grandad",
  "cast": [{ "id": "cast_...", "name": "Pip", "available": true, "portrait_url": "/v1/cast/cast_.../pictures/portrait" }],
  "message": "Filming: 5 of 12 shots", "notes": [], "storyboard_source": "model",
  "shots": [{
    "id": "s4k2m9x0a", "index": 0, "narration": "Every night at dusk, the lamp was lit.",
    "picture": "a lighthouse on a rock at dusk above a calm sea", "motion": "slow push in", "sound": "waves on rocks",
    "cast": [], "seconds": 5, "hold": 0, "offset": 0, "take": 0, "start": 0, "length": 5,
    "keyframe": { "state": "ready", "job_id": "img_...", "progress": 1, "url": "/v1/films/film_.../shots/s4k2m9x0a/picture?v=1", "error": null },
    "keyframe_stale": false,
    "voice": { "state": "ready", "job_id": null, "progress": 1, "url": "...", "error": null, "seconds": 3.2 },
    "takes": [{ "n": 1, "state": "working", "job_id": "vid_...", "progress": 0.4, "url": null, "error": null, "seconds": null, "clips": 1, "verdict": null }],
    "sfx": { "state": "waiting", "job_id": "snd_...", "progress": 0, "url": null, "error": null }
  }],
  "music": { "state": "ready", "job_id": "mus_...", "progress": 1, "url": "/v1/films/film_.../music?v=1", "error": null, "seconds": 61 },
  "mix": { "narration": 1, "music": 0.5, "sound": 0.7, "duck": true, "crossfade": 0.4, "subtitles": false },
  "seconds": 55.6, "start_at": null,
  "progress": { "shots": 12, "filmed": 5, "pictures": 12, "spoken": 12, "clips_total": 12, "clips_done": 5, "eta_s": 3360 },
  "cut": null, "cut_stale": false, "owner": "you"
}
```

- `status`: `writing` (the storyboard), `storyboard`, `scheduled` (rolls at `start_at`), `filming`, `assembling`,
  `done`, `failed` (with `message`: fix and roll again), `cancelled` (stopped; roll carries on).
- A part's `state`: `none`, `waiting` (queued), `working`, `ready`, `failed`. `job_id` names the generator job while
  there is one: pictures, clips and the score are ordinary jobs of your library; lines and sounds are helper jobs
  that are removed once the film has its copy.
- A shot's `length` is its planned `seconds`, or longer when its line needs more (the line as spoken, plus 0.3 s
  before and 0.5 s after), plus `hold`. `start` is where it sits with the current cross-fade.
- `cut`: `{job_id, seconds, url, poster_url, subtitles_url, made_at}`: the finished film, a `video` job of the
  library (`params.mode` is `film`). `cut_stale` is true when the storyboard or the timeline changed since.
- `mix`: levels 0 to 1.5, `crossfade` 0 to 1.5 s (never more than half the shortest shot).

```sh
curl -s $MOONPIE_URL/v1/films -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"premise": "A small tin robot keeps a lighthouse. One evening a lost boat knocks at the door.", "length": 60,
       "style": "gouache storybook", "narrator": {"voice": "bm_george"}}'                           # 201, writing
curl -s $MOONPIE_URL/v1/films/film_k2m8x0q4z7ab -H "Authorization: Bearer $MOONPIE_API_KEY"         # storyboard
curl -s $MOONPIE_URL/v1/films/film_k2m8x0q4z7ab/roll -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -H 'Content-Type: application/json' -d '{"start_at": 1796252400}'                                  # tonight
curl -s -X PATCH $MOONPIE_URL/v1/films/film_k2m8x0q4z7ab -H "Authorization: Bearer $MOONPIE_API_KEY" \
  -H 'Content-Type: application/json' -d '{"mix": {"music": 0.3, "subtitles": true}}'                # nudge
curl -s -X POST $MOONPIE_URL/v1/films/film_k2m8x0q4z7ab/assemble -H "Authorization: Bearer $MOONPIE_API_KEY" -d '{}'
```

## Settings

All under `generators.showrunner` ([CONFIGURATION.md](CONFIGURATION.md#generators)):

| Setting | Default | What it does |
|---|---|---|
| `llm_model` | unset | The model that writes storyboards (unset: the default model) |
| `max_films_per_owner` | 50 | Films one key or user may keep |
| `video_window` | 4 | Clips of one film that wait or run at once |
| `max_clips_per_shot` | 2 | Clips a long shot may be made of (5 s each) |
| `clip_quality` | `quality` | `fast` (4 steps) or `quality` (8 steps) |
| `auto_retakes` | 1 | Times a failed picture, line or clip is tried again |
| `dailies_check` | false | The vision model checks every clip and has a bad one filmed again |
| `dailies_model` | unset | The vision model for that check |
| `clip_minutes` | 8 | Minutes per clip, for the estimate shown while filming |
| `assemble_threads` | 4 | ffmpeg threads of the assembly |

## How it is built

- One table, `films` (created by the module): the owner, the status and a JSON record with the storyboard and, per
  shot, what was made. A film's own folder, `outputs/films/<id>/`, keeps a copy of every picture, line, clip, sound
  and the score, so the film does not depend on the library keeping the jobs.
- The storyboard is one schema-checked language-model call (`storyboard.ts`): narration, picture prompt, camera note,
  sound cue and cast per shot.
- `advance` looks at the film and starts whatever is missing: pictures (FLUX.2 with the cast's pictures as
  references), then per shot the line (the Voice studio's speech route, in the narrator's voice), the clip (the video
  model, image-to-video from the shot's picture; a continuation starts on the last frames of the clip before it, as
  [Extend, smooth](VIDEO-EXTEND.md) does), a sound and one instrumental for the whole film (ACE-Step). It runs after
  every finished job of the film, every 15 seconds, and at start-up.
- Assembly (`assemble.ts`) is two ffmpeg steps: each shot becomes a silent segment of exactly its length (clips
  joined and trimmed, or a pan over the picture), cached under a name made of its inputs; then the segments are
  cross-faded and the narration, the score (side-chained under the voice) and the sounds are laid on the timeline.
  The result is filed as a finished `video` job.

## Not in this version

- Clips are 16 frames a second and at most 5 seconds each, as the video model makes them; characters can still drift
  between shots (references help, they do not solve it).
- The take preview on the timeline plays a take's first clip; the joined shot is seen in the exported film.
- Dragging blocks on the timeline: cuts are moved with the two sliders of the selected shot.
- Lip-synced dialogue, and an agent tool that starts a film.
