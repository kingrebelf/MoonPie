# Foley: add sound to a video

Every clip the video model makes is silent. **Add sound** looks at a clip, proposes the sounds it needs, makes the
ones you keep and puts them under the picture. The result is a **new clip next to the silent one**: the original is
never changed.

## In the Studio

1. On a finished video, press the sound button on its card (or **Add sound...** in the `...` menu or in the clip's
   details). The same dialog opens from **Workflows > Foley**, where you pick a clip first.
2. Moon-Pie looks at the clip and proposes a **cue sheet**: for example "steady rain on a tin roof" for the whole
   clip, "old wooden door creaks open" at 1.2 s, "two slow footsteps on wet gravel" from 3.0 s, and, unticked, a
   short score. **What it saw** tells you how it read the clip. **Look again** asks once more.
3. Tick what you want. Change a description, pick another engine, type other times or **drag a cue** on the
   timeline to the right moment (drag its right edge to make it longer or shorter). **Add cue** adds one of your own.
4. Press **Make it**. The sounds are made at the same time; about half a minute later, when the sound models are
   loaded, the new clip appears beside the original, named "... (sound)".
5. Not happy with one sound? Open **Change sound...** on the sounded clip and press **Redo** on that cue: only that
   sound is made again. Moving a cue or changing its **level** (or the master level) makes nothing again: the kept
   sounds are mixed anew. While the dialog is open on a sounded clip, playing the preview plays its cues at the
   levels you have set, so you hear a change before you save it. Each change is saved as one more clip, so you can
   compare and delete the ones you do not want.

Which engine makes what:

| Engine | Good for | Longest cue |
|---|---|---|
| MOSS-SoundEffect (`moss`) | Long beds: rain, wind, a room, a crowd | 30 s |
| Stable Audio 3 Small (`sa3`) | Short sounds: a door, a step, a splash | 47 s |
| ACE-Step (`ace`) | One short instrumental score per clip | 120 s |

Things to know:

- The model sees eight frames, so timing is rough: fine for rain, not frame-exact for a slammed door. That is why
  cues can be dragged.
- The vision model sometimes proposes sounds for things that are not there. Nothing is made until it is ticked.
- With no chat model that reads pictures on the server, the proposal is written from the clip's text prompt instead
  (the dialog says so). You can always write the cues yourself.
- A clip that already has sound (a joined clip of sounded parts, a lyric video) keeps it under the new sounds; its
  level is the **Clip's own sound** row, which can be switched off.
- Sound cannot be added in incognito: the new clip is stored by design.
- Deleting the silent clip does not delete its sounded versions.

## API

Scope `video`; making sounds also needs `sound` (the request is refused with 403 otherwise). The routes work on the
caller's own clips (admins: anyone's).

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/jobs/{id}/foley` | What can be done with this clip: `available` / `reason`, `duration`, `engines` (with `installed`), `vision` (`available`, `model`), `has_audio`, `limits`, the kept `proposal`, `takes` (its sounded versions), and for a sounded clip `take` (its cue sheet) and `cue_urls` (each cue's sound) |
| POST | `/v1/jobs/{id}/foley/cues` | Look at the clip and propose a cue sheet. Nothing is made. Kept with the clip: a second call answers from it (`cached: true`) unless the body says `"refresh": true`. Answer: `saw`, `cues`, `basis` (`vision` or `prompt`), `frames`, `model`, `seconds` |
| POST | `/v1/jobs/{id}/foley` | Make it. Body: `cues` (below), optional `name`, `master_db` (-24 to 6), `original_db` (level of the clip's own sound, `null` to leave it out), `saw`. Answers 202 with the new video job (`parent_id` the silent clip, `params.mode` `foley`, `params.foley` the cue sheet) |

A cue: `start` and `end` in seconds, `description` (2 to 300 characters), and optionally `id`, `engine` (`moss`,
`sa3`, `ace`; default: `moss` for a cue that covers most of the clip, else `sa3`), `gain_db` (-30 to 12, default -6),
`enabled` (default true), `seed`, `redo`. A cue marked `redo` that still carries the seed of the take it came from gets a fresh seed, so the redo really is a new sound.

Posting to a **sounded** clip makes another new clip from it. A cue keeps its sound when its `id`, `description`,
`engine` and length are unchanged and it does not say `"redo": true`; every other ticked cue is made. So:

```bash
# Look, then make the proposal as it is
curl -s -X POST $MOONPIE/v1/jobs/vid_abc/foley/cues -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{}' > sheet.json
jq '{cues: .cues, saw: .saw}' sheet.json | curl -s -X POST $MOONPIE/v1/jobs/vid_abc/foley \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d @-

# Redo one cue of the sounded clip vid_def: send its cue sheet back with "redo" on that cue
curl -s $MOONPIE/v1/jobs/vid_def/foley -H "Authorization: Bearer $KEY" \
  | jq '{cues: (.take.cues | map(if .id == "c2" then . + {redo: true} else . end))}' \
  | curl -s -X POST $MOONPIE/v1/jobs/vid_def/foley -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d @-
```

The finished job's files: `video.mp4` (the picture, copied bit for bit, with an AAC sound track), `poster.jpg`,
`last.png`, `soundtrack.wav` (the mix alone) and `cue-<id>.wav` for every cue that has a sound
(`GET /v1/jobs/{id}/files/<name>`). It plays and downloads like any video (`GET /v1/jobs/{id}/video`).

Agents have the same thing as the tool `add_sound_to_video` (a finished video id, optional cues; without cues the
proposal is made and its ticked cues are used): server-side agent sessions, the harness over HTTP, and the web chat's
media tools all offer it when the caller has the `video` and `sound` scopes ([AGENTS.md](AGENTS.md#media-tools)).

## How it works

- **Looking**: ffmpeg takes `generators.foley.frames` frames (default 8), each from the middle of its share of the
  clip, at most 512 pixels wide. They go to the chat model with a vision projector (`generators.foley.vision_model`,
  or the default model when it reads pictures, or the first that does) as one chat request of the caller, with the
  time of each frame and the clip's own prompt. The answer is JSON: what it saw and the cues, each an ambience, a hit
  or a score with a start, a length and a loudness.
- **Making**: every ticked cue that has no kept sound becomes a hidden job of its engine, all submitted at once, in
  the caller's queue class and against the caller's daily job quota. The sound engines share a GPU, so their jobs run
  one after the other on it; a score runs on ACE-Step's GPU at the same time. When all are done their `audio.wav`
  files are copied into the new clip's folder and the hidden jobs are deleted. If one fails, the new clip fails and
  names the cue; cancelling the clip cancels its sounds.
- **Mixing**: one ffmpeg run on the CPU. Each cue is cut to its length, faded in and out, set to its level and moved
  to its moment; the clip's own sound goes under them when kept; then the master level and the same limiter the song
  mixer uses (ceiling -1 dBFS). The picture stream is copied, not encoded again.
- A restart of the server while sounds are being made carries on: the clip waits for the jobs it already asked for.

Settings (`generators.foley`, [CONFIGURATION.md](CONFIGURATION.md#generators)): `vision_model`, `frames`, `max_cues`
(default 8), `propose_score`.

Timing on this hardware (to be confirmed after deploy): about 2 s to look with the vision model loaded, then one or
two short sound jobs: about half a minute when the sound model is loaded, a few minutes if it has to load first.
