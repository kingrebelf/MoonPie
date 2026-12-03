# Lyric Video: turn a song into a video

**Make video** on a song gives you something you can post: the song with its words lighting up in time, a
visualiser, or a music video with a scene for every part of the song. The video is a **new item next to the song**;
the song is never changed.

## In the Studio

1. On a finished song, press the video button on its row (or **Make video...** in the `...` menu or in the song's
   details). The same dialog opens from **Workflows > Lyric Video**, where you pick a song first.
2. Pick a style:
   - **Karaoke**: the lines light up word by word over the cover. The line before stays dim above, the next one
     waits dim below. CPU only.
   - **Visualiser**: the cover, the title and a moving waveform, with the sung line underneath if you like. Works
     for instrumentals too. CPU only.
   - **Music video**: one looping scene per section of the song (verse, chorus, bridge ...), painted by the image
     model and animated by the video model, under the lyrics. A chorus that comes back shows the same scene. This
     one uses the GPUs for a long time: it runs in the batch class behind everyone's own work, so start it and come
     back later. You can read and change each scene's description before you start; scenes you leave empty are
     written by the language model.
3. **The preview plays at once** in the browser, with the song: what you see is what will be rendered. Choose the
   shape (**9:16 tall**, **1:1**, **16:9**), the font (Fraunces, Figtree or JetBrains Mono, the app's own), the
   highlight colour and the title.
4. Press **Render**. The MP4 (1080 pixels on its short side, 30 frames a second, with the song as its sound) lands
   in the Library next to the song, named "... (karaoke video)". A three minute karaoke video takes about a minute
   and a half.

Where the timing comes from:

- ACE-Step songs up to three minutes come with time-stamped lyrics (`lyrics.lrc`): those are used as they are.
- Any other song (LeVo, uploads, longer songs) is **listened to** first: faster-whisper hears the vocals (the vocal
  stem when the song has stems) and the written lyrics are lined up with what was heard, so the words on screen are
  the words you wrote, at the times they were sung. When there are no written lyrics, or too little matches, the
  heard words are shown instead and the dialog says so. Press **Listen for the words** in the dialog, or just press
  Render: the render listens first when it has to. The result is kept with the song.
- Timings are per line. Inside a line the words share the time by their syllables, which is what the sweep follows:
  lines light up in time, single syllables only roughly.
- **Edit lines** lets you correct a word or nudge a line's start before rendering.

Things to know:

- A video made from a song that may not be used commercially (LeVo: personal, research and education use only) may
  not either. The dialog says so before you render, and the video carries `commercial_use: false`.
- Letters the app's fonts do not have (the files hold Latin letters) are drawn with a system font.
- Not available in incognito.

## API

Scope `sound`. A music video also needs `images` and `video`.

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/music/{id}/lyric-video` | What the song can become: `styles` (each `available` or with a `reason`), `shapes`, `fonts`, `accents`, the timed `lines` and where they came from (`timing`: `lrc`, `aligned`, `heard`, `none`), `can_transcribe`, `cover_url`, `audio_url`, `license_note`, `sections` (the parts a music video would give a scene) and the `videos` already made |
| POST | `/v1/music/{id}/lyric-video/lines` | Listen to a song that has no timed lines and keep them with it. Answers like the GET |
| POST | `/v1/music/{id}/lyric-video` | Render. Answers 202 with the new video job (`parent_id` the song, `params.mode` `lyric_video`, `params.lyric_video` the settings) |

Body of the render request, every field optional:

| Field | Values | Default |
|---|---|---|
| `style` | `karaoke`, `visualiser`, `music_video` | `karaoke` |
| `shape` | `tall` (1080x1920), `square` (1080x1080), `wide` (1920x1080) | `tall` |
| `font` | `fraunces`, `figtree`, `mono` | `fraunces` |
| `accent` | `gold`, `violet`, `mint`, `rose`, `ice` | `gold` |
| `title` | Up to 80 characters | The song's name |
| `show_title` | true / false | true |
| `show_lyrics` | Visualiser: show the sung line | true |
| `lines` | Your own `[{start, end, text, section?}]` instead of the server's | |
| `scenes` | Music video: your own `[{key, prompt}]` for sections (`key` from `sections`) | Written by the language model |
| `name` | Name of the new video | "<song> (karaoke video)" |

```bash
curl -s -X POST $MOONPIE/v1/music/mus_abc/lyric-video -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"style": "karaoke", "shape": "tall"}'
```

The finished job's files are `video.mp4`, `poster.jpg` (a frame with words on it), `last.png`, and for a music video
`scene-<key>.mp4` for each scene. It plays and downloads like any video (`GET /v1/jobs/{id}/video`).

## How it works

- **Karaoke and visualiser** are one ffmpeg run on the CPU, started by the server itself (no worker, no GPU). The
  cover is blurred and darkened for the background, which pushes in slowly over the song; the cover sits on top as a
  card; the words are an ASS subtitle script drawn by libass with the app's fonts
  (`apps/server/assets/lyric-video/fonts`); the visualiser adds ffmpeg's `showwaves`. A song without a cover gets the
  app's night gradient. At most `generators.lyric_video.max_renders` videos render at a time (default 1), each on
  `threads` threads (default 4); the others wait and say so.
- **Music video**: the lines are cut into sections (the headings in the lyrics, or by pauses when there are none),
  at most `max_scenes` different ones (default 8). The language model (`scene_model`) writes a picture prompt per
  scene; the image model paints it in the video's shape; the video model animates it for five seconds
  (`scene_quality`, default `fast`, 480p). Those are hidden jobs in the `batch` class, one after the other. Each clip
  is then played forwards and backwards (a loop with no jump), scaled to the frame and repeated for as long as its
  section lasts; the lyrics go on top. The scene clips are kept in the video's folder and the hidden jobs deleted.
  If the language model is busy or not allowed, each scene gets a plain prompt from the song's style and words.
- A restart of the server carries on where it was: finished scenes are not made again.

Settings (`generators.lyric_video`, [CONFIGURATION.md](CONFIGURATION.md#generators)): `max_renders`, `threads`,
`max_scenes`, `scene_model`, `scene_quality`.

Measured on this server's CPUs: 60 s of 1080x1920 karaoke renders in about 34 s on four threads. A music video costs
one picture and one five second clip per scene: six to eight clips for a normal song, about an hour of the video
pair.
