# Extend a video clip, and join clips

The video model makes clips of at most five seconds. To get a longer shot, make a clip, then **extend** it: the
next clip starts exactly where the first one ended. Do that a few times and **join** the parts into one video.

## In the Studio

- On a finished video, press the fast-forward button (or choose **Extend this clip** in the `...` menu, or in the
  clip's details).
- Pick how the next clip starts:
  - **From the last frame**: the final picture of this clip becomes the first picture of the next one. Works with
    any clip. (It is what you could already do by hand with the "Last frame" download.)
  - **Smooth continuation**: the next clip starts with the last 2 to 5 frames of this one, so speed and direction
    carry on without a jolt. More frames keep the motion steadier; fewer leave the model more room to change things.
- Write what happens next (the old prompt is filled in), choose a length and quality, and press **Extend clip**.
- The new clip is linked to the old one. Its card says **Part 2** (then Part 3, ...). The details drawer shows the
  whole run as a film strip.
- In the details of any part, **Join N clips** makes one new video from part 1 up to that part. With **Smooth the
  seams** on (the default), the frames each part repeats from the one before are dropped, so nothing stutters.
  The joined video appears in the gallery with a gold "clips joined" tag and can be downloaded like any clip.

The desktop app has the same two actions in the gallery's `...` menu of a video ("Extend this clip...", and "Join
parts 1-N into one video" on a continuation).

Not available in incognito: joining (the joined video is stored on the server by design). Extending works in
incognito; an incognito clip can only be extended from the incognito tab.

## API

All three routes need the `video` scope and work on the caller's own clips only (admins: anyone's). They are on the
main API and on the focused Video studio page (`/api/studio/v1/...` of a `studio:video` listener).

### `POST /v1/jobs/{id}/extend`

Creates 1 to 4 new video jobs (answer **202**, the usual create answer). Every field is optional; what is left out is
taken from the clip being extended. The new clip always has the size and shape (`resolution`, `aspect`) of that
clip, so the two can be joined without scaling.

| Field | Default | Notes |
|---|---|---|
| `mode` | `last_frame` | `last_frame` or `smooth` |
| `overlap` | `4` | `smooth` only: frames carried over, 2 to 5 |
| `prompt` | the clip's prompt | 2 to 2000 characters |
| `seconds` | the clip's length | 1 to 5 |
| `quality`, `steps`, `guidance`, `conditioning_scale`, `negative_prompt` | the clip's | as for `POST /v1/videos` |
| `seed`, `variations`, `name` | random, 1, "<name> · part N" | as for `POST /v1/videos` |

`image` and `keyframes` are refused (422): the start of the new clip is the end of this one. The clip must be
finished (409 otherwise). Another key's clip answers 404.

The new job is an ordinary video job. It also has:

- `parent_id`: the clip it continues;
- `params.mode`: `extend`;
- `params.extend`: `{of, mode, overlap, sequence_id, index}`; `sequence_id` is the first clip of the run and `index`
  counts from 1 for its first continuation;
- `params.inputs`: the keyframes it started from (frame 0, or frames 0 to overlap - 1).

```bash
curl -s "$MOONPIE_URL/v1/jobs/vid_abc/extend" -H "Authorization: Bearer $MOONPIE_KEY" \
  -H 'Content-Type: application/json' -d '{"mode": "smooth", "overlap": 4, "prompt": "the fox leaps over a log"}'
```

### `GET /v1/jobs/{id}/sequence`

The run a clip belongs to: `{object: "video.sequence", sequence_id, chain, clips}`. `chain` is the list of ids from
the first clip down to this one; `clips` are the job objects of the chain followed by this clip's own continuations
(newest first), each with `extend` (or null for the first clip). Only clips the caller may see are listed.

### `POST /v1/videos/join`

`{"ids": ["vid_a", "vid_b", ...], "trim_overlap": true, "name": "..."}`: 2 to 12 finished clips, in playing order.
Answers **201** with the new video's job object (already `succeeded`, `op: "join"`, `params.mode: "joined"`,
`params.joined: {ids, trimmed}`). Its files are `video.mp4`, `poster.jpg` and `last.png`, served by the usual video
routes, so a joined video can itself be extended.

- Every clip is scaled (letterboxed if needed) to the size of the first one, at 16 fps, H.264.
- With `trim_overlap` (default true), a clip that continues the clip right before it in `ids` loses its first
  `overlap` frames: those repeat the end of the previous clip.
- The server joins with its own ffmpeg (`generators.ffmpeg` in the config), using at most 4 threads, at most two
  joins at a time on the server and one per key or user (another one meanwhile answers 429 with `Retry-After`). No
  worker and no GPU are involved. Without ffmpeg the answer is 503.
- A join is a job for the limits: it counts against the key's (and account's) daily job quota and is refused while
  the video queue is full (`generators.max_active.video`), with 429.
- Refused in incognito (409 `incognito_unavailable`), and for incognito clips.

## How it works

The video worker (Wan 2.2 VACE-Fun) already takes keyframes: pictures pinned to frames of the new clip. For each
keyframe frame the model's mask says "keep this frame", for every other frame "generate this frame"
(`build_inputs` in `workers/video/video_engine.py`). The server turns an extend request into a normal
`POST /v1/videos` request:

- last frame: the clip's `last.png` as one keyframe at frame 0;
- smooth: the last `overlap` frames of the clip's `video.mp4`, read with ffmpeg, as keyframes at frames 0, 1, ...
  (position `i / (num_frames - 1)`, which the worker rounds to frame `i` exactly).

Nothing new runs on the GPU and the worker is unchanged. Code: `apps/server/src/generators/video-extend.ts`, shared
types `packages/shared/src/video-extend.ts`, web `apps/web/src/pages/studio/videoExtend.tsx`, desktop
`apps/desktop/src/renderer/screens/studio/videoExtend.tsx`.

**Not yet checked on the real model:** how good the smooth continuation looks. The mechanism (several kept frames at
the start of the clip) is the one the model was trained with for keyframes, but whether 2, 4 or 5 frames gives the
best hand-over, and whether the generated part drifts in colour from the kept frames, needs a look at real clips.
