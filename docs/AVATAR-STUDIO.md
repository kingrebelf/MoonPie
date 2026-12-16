# Avatar studio: talking videos of you

The Avatar studio makes videos of a person talking: you write a script (or bring an audio file), pick your cloned
voice, and get a video of you saying it, with your look, your gestures and your way of moving. It lives in the Studio's
**Avatar** tab, under **Talking videos** (the live conversation is next to it), in the desktop app's Studio, and in the
API (`/v1/avatars/profiles*`, `/v1/avatars/videos*`, scope `avatar`: [API](API.md#avatar-studio-profiles-and-talking-videos)).

The live avatar draws its face as photorealistic ASCII art by default (Look → Feel → ASCII, on any face): see
[ASCII art](ASCII-ART.md).

## Two tiers

| | Live | Prerecorded |
|---|---|---|
| For | Talking to a face in real time (the Avatar tab's **Live** mode, the page at `/avatar`) | Talking videos from a script (the **Prerecorded** mode: this page) |
| Engine | MuseTalk 1.5 on a prepared look, frames streamed as they are made | LatentSync 1.6 on your own footage (optionally trained on you), finishing, chunks |
| Voice | Kokoro (built-in voices) or Chatterbox with your cloned voice (`sample`: a library voice id) | The Voice studio's narration in your cloned voice (a voice id) |
| Speed (one V100) | First frame 0.16 s after a sentence's audio, 34 to 38 fps (25 needed) | 13 to 26 s of GPU time per second of video, plus finishing |
| Memory | 3.1 GB peak in PyTorch, 4.8 GB for the face process; the voice process about 3.9 GB | 12.7 GB (instant), 18 GB (training), 31 GB (generative) |
| Settings | The live avatar's own (look, expression, voice, emotion, conversation) | The video settings below |

Live latency, measured: the face worker answers a 2 s, 4 s or 8 s sentence with its first frame in 0.16 to 0.17 s and
makes frames at 34 to 36 fps (37.6 at the "Small" video size); text to speech with a built-in voice takes 0.19 s for
two sentences once warm. A cloned voice runs on Chatterbox: about 3 s per sentence once warm (6.5 s for two
sentences) and about 25 s more for its first sentence while it loads, so a cloned voice makes the live avatar answer
in seconds rather than at once.

**A profile as a live avatar.** On a profile's page, "Use as a live avatar" makes a look of the live avatar from the
profile's prepared idle loop (your own calm movement, one expression) or from its portrait (animated, five
expressions), and switches the Avatar tab to Live with that look and the profile's voice selected
(`POST /v1/avatars/profiles/{id}/live-look`). The look is prepared once on first use (about a minute; 62 s measured
for a 6 s idle loop).

## How it works

1. **A profile is a person.** You record yourself (the studio walks you through it) or upload clips you already have.
   Every clip is checked: resolution, frame rate, one face in view, face size and detail, lighting, contrast, motion
   blur, sound, talking, head turns and gestures. Each check that is not good tells you what to change.
2. **Your footage is prepared** once: every clip at 25 fps, cut into 3-second stretches scored for how much your hands
   move, how much your head moves, how often you look into the lens and how much you talk; plus an idle loop and your
   sharpest portrait.
3. **A video** is made by one of two engines:
   - **Instant** (LatentSync 1.6): the studio stitches stretches of *your own footage* that match the style you ask for
     (calm or expressive hands, steady or lively head, eye contact) into a driving video as long as the speech, with
     cross-fades and forward/backward playback so there is never a jump cut, then generates the mouth (512 px) to the
     speech. Your real face, body, gestures and background stay; only the mouth area is new. Long scripts are made in
     30-second chunks cut at pauses and joined: the footage runs on across the joins, so they do not show.
   - **Generative, experimental** (InfiniteTalk on Wan 2.1 14B): the model makes head, face, shoulders and hands move with the speech,
     starting from your footage (video-to-video, which keeps your body language) or from your portrait. It makes 480p
     video in 3.2-second windows that carry the last 9 frames over, so long videos flow; then it is upscaled.
4. **Finishing**: crop to the framing and aspect, GFPGAN face restoration blended with the original (so skin keeps its
   texture), Real-ESRGAN upscaling, background kept, blurred, replaced (picture or colour) or green screen (BiRefNet
   matting, smoothed over time), and the frame rate you ask for.
5. **Training** (optional, recommended): the lip-sync model is fine-tuned on your footage, so your mouth, teeth and lips
   move the way yours do. When a run finishes, instant videos use it (switch it off per video or per profile).

## Recording yourself

The guided recording has five steps. Do them in one sitting, same clothes and light:

| Step | How long | What to do |
|---|---|---|
| Talk to the camera | 2 min | Look into the lens and talk naturally: introduce yourself, explain something you know well |
| Talk with your hands | 1 min | Explain something with your usual gestures, hands inside the frame |
| Turn your head | 20 s | Slowly left, middle, right; tilt up and down a little |
| Expressions | 30 s | Smile, laugh, look serious, surprised, talking as you do |
| Listen quietly | 20 s | Look at the camera and listen; blink and breathe normally (this becomes the pauses) |

Tips that matter most, in order: light on your face from the front (a window or a lamp behind the camera), the camera
at eye level and still (a tripod or a stack of books), 1080p or 4K, your face at least 300 px tall (half-body: face
about a fifth of the frame height), a quiet room and the microphone close, plain clothes, one person in view.

**How much footage**: 10 seconds is enough for instant videos (they will loop what there is). 2 minutes is the minimum to
train; 5 to 10 minutes with all five steps is what makes trained videos look and move like you. More footage of
different moods gives the instant engine more stretches to choose from.

## Settings

| Setting | What it does |
|---|---|
| Engine | Instant (your footage, fast, best likeness) or Generative (new motion, slower) |
| Start from (generative) | Your footage (keeps your gestures) or your portrait |
| Gestures, Head motion | Instant: which stretches of your footage are picked. Generative: told to the model |
| Eye contact, Expression | Instant: favours stretches looking into the lens. Generative: in the prompt |
| Framing | As recorded, half body, head and shoulders |
| Aspect, Resolution, Frame rate | 16:9, 9:16, 1:1, 4:5 or as recorded; 480p to 4K; 24 to 60 fps |
| Background | Keep, blur, replace (picture or colour), green screen |
| Face restoration | GFPGAN, with a strength (60% keeps skin texture) |
| AI upscaling | Real-ESRGAN when the output is larger than what the engine made |
| Quality | Fast, Standard, High (diffusion steps) |
| Lip-sync strength | How strongly the mouth follows the audio |

Save the settings you like as the profile's defaults; the API takes the same names.

## Speed and memory

Measured on this server (Tesla V100-PCIE-32GB, one GPU per video). "s per s" is seconds of work per second of video.

| What | Speed | Peak VRAM |
|---|---|---|
| Footage check (CPU, MediaPipe face and hands) | 1.25 s per second of 1080p footage (20 s clip: 25 s) | none |
| Preparing a profile (CPU) | about 4 s per second of footage (20 s clip: 82 s) | none |
| Instant video, LatentSync, standard (14 steps) | 26 s per second of video (20 s: 8.7 min) | 12.7 GB |
| Instant video, fast (8 steps, no guidance) | 12.6 s per second of video (20 s: 4.2 min; 5.8 min end to end with a cold start, no face restoration) | 11.7 GB |
| Finishing at 1080×1920: face restoration + resize + encode | 11 s per second of video (GFPGAN 0.27 s per frame) | 3 GB |
| AI upscaling (Real-ESRGAN x2, only above 1.5x) | 0.29 s per frame | 2 GB |
| Background matting (BiRefNet) | 0.18 s per frame | 2 GB |
| Model loading on a cold worker | LatentSync 35 s | |
| Training: aligning the footage | 1.2 s per second of footage | 4 GB |
| Training: LatentSync fine-tune | 9.2 s per step (300 steps 45 min, 800 steps 2 h) | 18 GB |
| Generative video, InfiniteTalk fast (4 steps, no audio guidance), 480p | 246 s per second of video (5 s: 20.5 min) | 31.3 GB (the whole GPU) |
| Generative video, standard (4 steps, audio guidance 2: two model calls per step) | about 2x fast | 31.3 GB |
| Generative: one model call (81 frames at 448×896, ~30 k tokens) | 123 s: self-attention 79 s (xFormers, no FlashAttention on a V100), fp8 linears 30 s | |
| Generative: first load ever (merging the speed LoRA, writing the fp8 cache) | 18 min once; then 25 s (T5 on the CPU 52 s with an empty-weight build) | 35 GB host RAM |

Example: a 1-minute instant video at 1080p with face restoration takes about 37 minutes on one GPU. The U-Net of
LatentSync (0.55 s per 16 frames per step on a V100, measured; batching does not help, it is compute-bound) and its VAE
(three 512 px passes per frame) are the floor; a newer GPU is several times faster.

The generative engine is the expensive one on this hardware: a minute of video is about 4 GPU-hours at "fast". Use it
for short clips (an intro, a reaction), and the instant engine for long scripts.

## Translate a video

Every finished video has **Translate…** (and, for a video made from a profile, **Remake in another language…**). It
works the way HeyGen's video translate does, without a reshoot:

1. The video's speech is transcribed with its timings (faster-whisper, kept on the video for next time).
2. The lines are translated to fit their times (the shared translation step, [TRANSLATE](TRANSLATE.md); you can
   preview and edit the translation first: one line per original line keeps the timing line by line).
3. Each line is spoken in the person's voice by an engine that speaks the language (the same choice of engine as
   for translated speech: a cloned voice stays cloned where an engine allows it; the dialog only offers languages
   some installed engine speaks in that voice).
4. The lines go back on the original timeline: each starts where the original did, pauses keep their length when
   there is room, a line that is too long is sped up by at most 15% and otherwise pushes the next ones later.
5. **Translate** lip-syncs the same video again to the new speech (LatentSync on its own frames; played forward then
   backward when the translation runs longer). **Remake** makes the profile's video again with the same settings.

Measured on a V100 with a 20 s, 1080×1920 video: transcription with timings 3.4 s, five Spanish lines spoken with
Kokoro in a few seconds, re-lip-sync 30 s per second of video (21.6 s of Spanish: 13 min in all, 12.8 GB). With a
cloned voice each line takes a few seconds more on Chatterbox.

The result is a new video, "<name> (Spanish)", linked to the original (`parent_id`); the original is never changed.
Background music in the original is not kept (the new audio is the speech only). API: `GET`, `POST
/v1/avatars/videos/{id}/translate`, `POST …/translate/preview` ([API](API.md#avatar-studio-profiles-and-talking-videos)).

## What is not there yet

- **The generative engine's picture quality.** It runs on the V100 (fp8 weights, xFormers attention, T5 on the CPU),
  but after the first frames the person comes out soft while the background stays sharp, with or without audio
  guidance and at shift 2 or 7. The cause is in the V100 port, most likely the fp8 storage of the 14B weights or the
  merge of the step-distillation LoRA; the next test is fp16 weights split over two GPUs. Until then it is marked
  experimental and the studio defaults to the instant engine.
- **Several GPUs for one video.** A render runs on one GPU. Long instant videos could be cut into chunks on all free
  GPUs (the chunks are already independent); InfiniteTalk could use sequence parallelism if xFuser and FlashAttention
  ran on Volta (they do not).
- **Training the motion.** Training teaches the mouth (LatentSync). How you move comes from your footage at render
  time (the instant engine picks and plays your own stretches; the generative engine starts from them). A LoRA of the
  14B model on your gestures does not fit a 32 GB V100 in fp16.
- **Faster training.** About 9 s per step; caching the VAE latents of the training pieces would save about a third.
- **A commercial-use face detector** for LatentSync (InsightFace's weights are non-commercial).
- **Installer**: the two workers are not in the installer's catalogue yet; set them up by hand (worker README).

## Voices

Scripts are spoken by the Voice studio (a narration job you also see in the Voice tab), in the voice you pick: one you
cloned there, or a built-in one. A voice id from the newer voice profiles works as soon as the Voice studio offers them,
because the avatar studio hands the id to the same speech service.

## Privacy and consent

A profile is its maker's: other keys and users do not see it (admins do). Creating one requires confirming it is you or
that the person agreed. Nothing is made in incognito. Deleting a profile deletes its footage and prepared material;
videos and training runs are ordinary jobs you delete from their lists.

## Licences

The instant and trained modes use InsightFace's buffalo_l face detector (inside LatentSync), whose weights are for
non-commercial research only: treat those videos as non-commercial. The generative mode (InfiniteTalk, Wan 2.1, Apache-2.0)
does not use it. GFPGAN (Apache-2.0), Real-ESRGAN (BSD-3) and BiRefNet (MIT) are fine for commercial use.

## Setting it up

The workers, their environment and weights: [workers/avatar-video/README.md](../workers/avatar-video/README.md).
