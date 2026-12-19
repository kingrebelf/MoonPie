---
name: media-studio
description: Make pictures, cut-outs, 3D models, sound effects, speech and video with the Moon-Pie server's generators, choosing good settings and chaining steps. Use when the user asks for an image, icon, asset, 3D model, sound, voice-over or video clip.
---

# Media studio

You have media tools that run the server's generators and save files under `media/`.
Only the tools the server has installed exist; `list_media_capabilities` says what is
loaded (fast) and what must load first (slow the first time).

## Pick settings from the intent

| Intent | Settings |
|---|---|
| Quick look, ideas, "try" | Drafts: image `size: small`, 3D `quality: fast`, video `480p` + `fast` |
| "Final", "high quality", hero asset | image `size: large`, 3D `quality: high`, video `720p` + `quality` |
| Options to choose from | `variations: 2-4` (image, sound) |
| Icon, object, product, 3D source | image `aspect: 1:1`; prompt: one object, centred, plain background, no shadow |
| Scene, banner, desktop | `aspect: 16:9`; phone or poster `9:16` |
| Sound: click, hit, bite | 0.5-2 s; action 2-5 s; ambience/loop 10-30 s |
| Voice-over | `generate_speech`, mp3; wav if it will be edited |

Default to the middle setting when the user gives no hint. Say which settings you chose in
one line, and offer the faster or better option.

## Chains

- **3D model of a thing**: `generate_image` (1:1, one object, plain background) →
  `remove_background` → `image_to_3d` (it cuts out by itself if you skip the middle step,
  but doing it lets you check the cut-out). Export extra formats only if asked (`formats`).
- **Game-ready prop with sound** ("a crate with a matching sound"): the 3D chain above,
  then `generate_sound` describing the material and action ("wooden crate thud, short").
- **Bigger picture / 4K-8K texture**: `upscale_image` with `scale` 2, 4 or 8 (long side up to 8192 px). For many
  files, give each one an `output` path (e.g. next to the source in an `8k/` folder) and go one by one.
- **Edit**: `edit_image` with the path of the picture; describe what changes and what stays.
- **Animate a picture**: `generate_video` with `image` = the picture (start frame).
- **Clip with sound**: `generate_video`, then `generate_sound` with seconds = the clip length.
- **Song**: write the lyrics yourself (section tags `[Verse]`, `[Chorus]`, `[Bridge]` on their own
  lines), then `generate_music` with a style prompt (genre, mood, instruments, voice). It uses
  ACE-Step (commercial use OK) unless you pick `levo`; LeVo 2 songs are for personal, research and
  education use only, so say so to the user whenever you use it. Songs take minutes.
- **Someone's own voice** ("read this in Grandad's voice", "sing it as me"): `list_voices` shows
  the user's voice library. `generate_speech` takes a library voice by id or name. To sing a song
  in a cloned voice, give `generate_music` the `singer_voice` (it makes the song, then sings it again
  in that voice and keeps both), or run `voice_swap` on a song you already made (its `mus_` job id).
  Only cloned voices (made from a recording) can sing. Remind the user to use only voices they
  have the right to use.

Pass results on by their path (`media/image/x.png`) or job id. Run steps one after another,
each with the previous result. Video and the first job of a cold model take minutes: tell
the user before starting, and draft first.

## Prompts

Be concrete: subject, material, colour, lighting, camera/framing, style. For sound: source,
material, action, space ("crunchy bite into a crisp biscuit, close mic, dry room").
Never put text you want rendered exactly into an image prompt unless asked.
