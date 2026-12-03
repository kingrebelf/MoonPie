# Recast

Recast takes a video with a person in it and makes it again with a different-looking character who makes the same
movements. The scene, the camera and the timing stay. The voice can be changed too: the dialogue is spoken in a
voice of your library at the same timing, so the lips still match.

- In the app: **Studio > Video > Recast a video** (`/studio/video?mode=recast`), or the **Recast** card under
  **Workflows > Make**, which explains it and opens that form.
- API: `POST /v1/videos/recast` (scope `video`).
- Settings: `generators.recast.*` ([CONFIGURATION.md](CONFIGURATION.md)).

## Using it

1. **Video to recast.** MP4, MOV, WebM or MKV, up to 300 MB. The first `generators.recast.max_seconds` (default 30)
   seconds are used. One person in view works best; with several, the largest person of the first frame is followed.
2. **The new character.** One to four pictures of the same character (a face, the full body, another angle), or one
   of your avatar profiles (its portrait is the first picture). A plain background helps.
3. **Describe the character** (optional): a few words where the pictures leave something open.
4. **Scene.** *Keep the scene*: only the person is repainted. *New scene*: the whole picture is made new from the
   movement and your description.
5. **Sound.** Keep the original sound, no sound, or *Change the voice to ...* a cloned voice of your voice library.
6. **Confirm** that everyone real in the video and in the pictures is you, or agreed. Without it nothing starts.

The job appears in the Video gallery like any clip, with a progress line: reading the video, reading the movement,
part n of m, changing the voice, writing the video. A recast can be cancelled at any time; it stops at the next
denoising step.

How long it takes: every 5 seconds of video is one pass of the video model. At 480p and *Fast* (4 steps) one pass
is about 5 minutes on a GPU pair, so 30 seconds is about 40 minutes; *Quality* (8 steps) doubles that, 720p is
about five times slower. The steps run in the `batch` queue class by default: between two parts the pool may give
the GPUs to someone who is waiting.

## What happens

`POST /v1/videos/recast` stores the upload and answers with one `video` job. The server prepares that job itself
(`apps/server/src/generators/recast.ts`) with hidden jobs on the models that are already installed:

| Step | Who | What |
|---|---|---|
| 1 | ffmpeg | The source as 16 fps frames, cover-cropped to the video model's size nearest to its shape (832x480, 480x832, 640x640, 720x544, 544x720; the 720p sizes on request), and its sound as a WAV |
| 2 | `cutout` worker, op `video_prep` | Per frame: the person's mask (BiRefNet, limited to the box of the person followed) and the **pose picture**: DWPose whole-body keypoints drawn the OpenPose way (body, hands, 68 face points) |
| 3 | `video` worker, op `recast` | One job per piece of at most 81 frames. Outside the grown mask the model sees the source frame and keeps it; inside it sees the pose skeleton and paints the new character from the reference pictures |
| 4 | ffmpeg | The pieces joined, cut to the source's length |
| 5 | `music-voice` worker, op `convert` (only when the voice is changed) | Demucs separates the dialogue from music and background sound; Seed-VC speaks the dialogue in the chosen voice, frame for frame at the same timing; the background is mixed back |
| 6 | ffmpeg | Video and sound in one MP4, marked as AI-made |

**Long videos.** The model makes 5 seconds at a time. A longer video is cut into pieces that overlap: each piece
after the first starts on the last `overlap_frames` (default 5) frames of the piece before it, which it keeps
exactly as they are (the worker saves them lossless), and continues from there. When the pieces are joined, those
shared frames are dropped from the later piece. Every piece uses the same seed and the same reference pictures.
A last piece that would not be 4k+1 frames long is padded by repeating the final source frame; the padding is cut
off again.

**Why a pose skeleton and not depth.** VACE (and the Wan 2.2 VACE-Fun checkpoint used here) was trained on pose,
depth, scribble, optical-flow, grey and layout guides. Depth pins down the outline of the original body, its
clothes and hair included, which is exactly what a recast replaces. A skeleton carries the movement, the hands and
the mouth shape (the face points) and leaves the outline to the reference pictures.

**Lip sync.** Nothing is re-timed. The pose pictures carry the mouth of every source frame, the video has the
source's frame count, and Seed-VC converts the voice sample for sample without changing its length. For a voice
change the worker is told the audio is speech (`source_kind: speech`): the pitch moves by whole semitones to the
target voice's speaking pitch (a song would only move by octaves to stay in key).

**After a restart** a waiting recast is picked up again: the frames, the movement job and every finished piece are
kept in the job's `work/` folder until the end, so only the piece that was running is made again.

## Consent and marking

- The request must carry `consent: true`: the same promise the avatar studio asks for when a profile is made (the
  form uses the same `ConsentCheck` component). The server refuses with 422 before anything is stored. When, and by
  which key or user, it was given is kept with the job (`meta.consent`) and written to the audit log as
  `video.recast`.
- Only cloned voices you own (or shared ones) can be chosen, the rule of "sing in a library voice". Voices carry
  their own consent record from when they were cloned.
- Recast is refused in incognito: the consent record is stored by design.
- Every result says it is AI-made:
  - in the MP4's metadata: `comment` and `description` ("AI-generated video (Moon-Pie Recast, ...). The person
    shown was replaced by AI ..."), `ai_generated=true`, `digital_source_type=` the IPTC term
    `http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia`, `software=Moon-Pie Recast`
    (check with `ffmpeg -i video.mp4`);
  - in `provenance.json` next to it (`GET /v1/jobs/{id}/files/provenance.json`): the same, plus the model, whether
    the voice was changed, frames, seed and the consent time;
  - in the job: `params.ai_generated` and `metadata.ai_generated` are `true`.
  This is plain metadata, not a signed C2PA manifest and not a watermark in the pixels: re-encoding the file
  elsewhere can drop it.

## API

`POST /v1/videos/recast`, JSON (base64 or `data:` URLs) or multipart (`video` and `references[]` as file parts,
which is what the web form sends). Scope `video`. Answers 202 with the job, like `POST /v1/videos`. Also under
`/api/studio` on a focused Video studio page. `callback_url` works as on the other create routes.

| Field | Default | |
|---|---|---|
| `video` | required | The source video, at most 300 MB |
| `references` | | 1 to 4 pictures of the new character (12 MB each, at least 64 px) |
| `avatar_profile` | | Id of an avatar profile of yours; its portrait counts as the first picture. `references` and this together: at most 4 |
| `consent` | required | Must be `true` |
| `prompt`, `negative_prompt` | empty | What the new character looks like (2000 / 600 characters) |
| `background` | `keep` | `keep` or `new` |
| `resolution` | `480p` | `480p` or `720p`; the aspect is the nearest of 16:9, 9:16, 1:1, 4:3, 3:4 to the source |
| `quality` | `fast` | `fast` (4 steps) or `quality` (8 steps) |
| `seed` | random | 0 to 2147483647; all pieces use it |
| `mask_grow` | `generators.recast.mask_grow` | 0 to 0.25: room around the person, as a share of the longer side |
| `audio` | `keep` | `keep` or `none`; ignored when `voice` is set |
| `voice` | | A cloned voice of your library (`v` + 8 hex): the dialogue is spoken in it |
| `voice_similarity` | 0.7 | 0 to 1 |
| `voice_pitch` | `auto` | `auto` or -12 to 12 semitones |
| `name` | | Up to 80 characters |

The job (`GET /v1/jobs/{id}`): `params.mode` is `recast`, with `seconds`, `num_frames`, `pieces`, `source_seconds`,
`trimmed` (the source was longer than `max_seconds`), `audio` (`original`, `voice`, `none`), `voice`, `engine`;
`recast` is the progress: `{stage: waiting | reading | movement | video | voice | finishing | done, piece, pieces,
seconds, frames, voice, engine}`. Files: `video.mp4`, `poster.jpg`, `last.png`, `provenance.json`
(`GET /v1/jobs/{id}/video`, `/poster`, `/last-frame`, `/files/provenance.json`). A recast is not run again with
`POST /v1/jobs/{id}/rerun` (409: upload again from the form).

`GET /v1/videos/recast` tells a client what is possible: `{enabled, available, missing, engine, max_seconds,
overlap_frames, voice_swap, limits, backgrounds, consent_required}`.

Errors: 422 without `consent`, without pictures, for an unreadable or too short video, or a voice that is not a
clone; 404 for a voice or avatar profile that is not yours; 403 when `generators.recast.enabled` is off; 503 when
the video model, the cutout worker or (for a voice change) the voice-swap model is not installed or not healthy;
409 in incognito.

## Settings

| Setting | Default | |
|---|---|---|
| `generators.recast.enabled` | `true` | Offer Recast |
| `generators.recast.max_seconds` | `30` | Longest source; a longer one is cut here |
| `generators.recast.overlap_frames` | `5` | Frames each piece takes over from the one before |
| `generators.recast.engine` | `vace` | `vace`, or `animate` (see below) |
| `generators.recast.queue_class` | `batch` | Queue class of the hidden steps |
| `generators.recast.mask_grow` | `0.04` | Default room around the person |
| `pool.models.video.quads` | first four eligible GPUs | Groups of four GPUs the video worker may take ([GPU-POOL.md](GPU-POOL.md)) |
| `pool.models.video.quad_when` | `free` | `free`, `idle` or `never` |

## Installing

- The `cutout` worker needs two more files for `video_prep` (350 MB, Apache-2.0), in
  `${MOONPIE_RUNTIME}/models/dwpose/` (`CUTOUT_POSE_DIR`): `yolox_l.torchscript.pt` (hr16/yolox-onnx) and
  `dw-ll_ucoco_384_bs5.torchscript.pt` (hr16/DWPose-TorchScript-BatchSize5). Revisions and hashes are in
  `workers/cutout/manifest.json`. They are TorchScript files and run in the worker's own torch: no new package.
  The worker's `vram_mb` is now 3000 (was 2000).
- The `video` worker needs nothing new. The voice change uses the installed `music-voice` worker.

## More GPUs for video

The video worker now runs on one GPU, a pair, or four (`workers/video/README.md`): with four ids in
`CUDA_VISIBLE_DEVICES` rank 0 starts three more ranks and every denoising step is split over all four with the same
context parallelism the pair uses. The pool offers four GPUs only when `pool.models.video.quads` has a group and
`quad_when` allows it: by default when all four have the room right now. Otherwise the video worker gets, or waits
for, a pair exactly as before. See [GPU-POOL.md](GPU-POOL.md), "Two-GPU models".

## Wan 2.2 Animate (a second engine, tried once)

`generators.recast.engine: animate` sends the whole clip as one job to the worker `video-animate`
(`workers/video-animate/`): Wan 2.2 Animate 14B in replacement mode (scene *keep*) or animation mode (scene *new*).
It reads the expression from a clip of the face itself (`video_prep` with `face_crops`) instead of face points, and
takes one reference picture (the first). It runs on one GPU with 12 (*fast*) or 20 (*quality*) steps per 77-frame
segment: expect several times VACE's time.

**Tried on 3 December 2026** (V100S, GPU 2): the first load took 872 s including the fp8 cache; a 5 s clip at
*fast* took 3424 s (two segments, about 85 to 112 s per step), against about 6 minutes on VACE. It looks right
(movement, background and the reference character kept). At that speed it is only worth it for short clips at
night; `engine` stays `vace` by default. Setting it up on another machine:

1. Weights: `Wan-AI/Wan2.2-Animate-14B-Diffusers` (`transformer/`, `image_encoder/`, `image_processor/`,
   `scheduler/`, `model_index.json`; 73 GB; revision and hashes in the manifest). Text encoder and VAE are shared
   with the video worker (identical files). `workers/video-animate/fetch-weights.sh <dest dir> [KiB/s] [1|2]`
   downloads or resumes them with a speed limit and checks every file's sha256.
2. Add `pool.models.video-animate` with `spawn.env.VIDEO_ANIMATE_SOURCE_DIR` pointing at the weights.
3. On a free GPU: start the worker, `/load` (the first load builds the 17.6 GB fp8 cache: allow an hour and 40 GB
   of RAM), run one short recast, look at it, note the seconds per step and the peak VRAM.

## Checks on the GPUs

Nothing in this feature was run on a GPU while it was built. Until checks 2 to 5 have passed, set
`pool.models.video.quad_when` to `never` on a production machine (the default `free` takes four GPUs whenever all
four have the room). After deploying, on a quiet machine:

1. **The pair is unchanged.** One fixed job (`prompt` "a red fox runs through snow", 832x480, 5 s, `quality: fast`,
   `seed: 7`) on the pair before and after this change: `last.png` must be byte-identical (`sha256sum`).
2. **Four ranks load.** `PATCH /api/pool/models/video` `{"quad_when": "idle"}` with all four GPUs free of busy work,
   submit the same job: the pool log shows `video@gpu<a>+<b>+<c>+<d>`; the worker's rank logs show the four ranks
   pinning each expert one after the other; `/health.details` has `world: 4`, `mode: "4 GPUs"`, four `gpus` and
   three `rank_pids`.
3. **Four ranks compute the same picture.** Same job, same seed: compare `last.png` with the pair's. Expected:
   byte-identical (as pair against solo). If it differs, compare the frames numerically (max abs difference) and
   keep `quad_when: never` until that is understood.
4. **Timings.** From `timings.stages` of the job: seconds per denoising step on four ranks against the pair
   (measured pair: about 70 s for 81 frames at 480p). Also try `spawn.env.VIDEO_CP_MODE=hybrid` (ring 2 x ulysses
   2) and compare. GPU 0 sits in a PCIe x8 slot: try `quads: [[1, 0, 2, 3]]` and `[[2, 3, 1, 0]]` (the primary also
   runs the text encoder and the VAE) and keep the faster.
5. **Uneven token counts.** On four ranks: `aspect: "4:3"`, 480p, 5 s, no pictures (544x720 tokens x 21 latent
   frames do not divide by four; the worker switches that job to diffusers' uneven shards). It must finish and
   look normal; compare with the pair's result for the same seed (not necessarily bit-identical).
6. **Movement and mask.** A recast of a 3 s clip: the cutout job's `preview.jpg` shows the skeletons; its result
   says `pose_device` (`cuda:0`; `cpu` means the TorchScript files refused the GPU and ran slowly on the CPU) and
   `peak_vram_mb` (the 3000 MiB gate must cover it).
7. **A recast end to end.** A 6 to 8 s clip of one person, two reference pictures, scene *keep*: two pieces. Look
   at the join at 4.75 s, at the hands and the mouth, and at the edge of the repainted area. Then the same with a
   voice change: the dialogue in the new voice, the background sound still there, lips matching.
   `ffmpeg -i video.mp4` shows the AI-made tags.
