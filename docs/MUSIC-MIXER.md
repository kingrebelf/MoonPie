# The song mixer, and vocal levels in sung-again songs

## Vocal levels when a song is sung in another voice

When a song is sung again in a library voice (*Sing in a library voice*, *Sing my upload in a library voice*, a new
song with `singer_voice`, a voice profile), the music-voice worker replaces the vocal stem and mixes it back over the
backing track. Two things keep the new vocal at the right level:

- **Level matching by section.** The converted vocal follows the original vocal's loudness in 3-second sections
  (every second), not with one gain for the whole song: a clone that sings a soft verse too loud or a chorus too
  quietly is corrected where it happens. Each section's correction stays within ±12 dB and within 10 dB of the whole
  song's, is smoothed over neighbouring sections, and quiet stretches (no singing) take the whole song's gain, so a
  dropout is never boosted and nothing pumps. The job reports `vocal_gain_db` and `vocal_gain_range_db`.
- **A gentle limiter on the master** (ceiling -1.5 dBFS, 5 ms look-ahead, 150 ms release) before the peak is
  normalised to -1 dBFS: a few loud vocal peaks neither clip nor pull the whole song down. `limiter_db` in the job's
  result says how much it took off at most (0 when it did nothing).

If a vocal still sits wrong, mix it yourself:

## The mixer

Every song that has stems (vocals and backing, from LeVo, from *Split vocals / backing*, or from a song sung in another
voice) can be mixed: Music gallery → a song's menu → **Mix stems…**, or **Mix stems** in its details (web and desktop).
A song without stems says so and offers to split it first.

| Control | Range | What it does |
|---|---|---|
| Level, per stem | -30 to +12 dB | Volume of that stem |
| M / S | | Mute; solo (when any stem is soloed only soloed stems play) |
| Balance | full left to full right | The far side is turned down (a stereo stem keeps its own image) |
| EQ | -12 to +12 dB each | Low shelf at 200 Hz, a bell at 1.5 kHz (Q 0.9), high shelf at 6 kHz |
| EQ presets | | Vocal presence (low -1, mid +3, high +1.5), De-mud (low -4, mid -1), Air (high +4), Warm (low +2, high -2), Flat. They set the three bands, which stay editable |
| Master level | -24 to +6 dB | The whole mix |
| Limiter | on by default | Peaks kept under -1 dBFS (ffmpeg `alimiter`; a fast compressor in the preview) |

- **Live preview** in the browser (Web Audio) while you move the controls: the same chain the server renders.
- **A/B**: *A: your mix* and *B: original* switch instantly, in sync.
- **Save settings** keeps them with the song (non-destructive; the files are not touched). **Reset to the original**
  forgets them.
- **Save mix** renders the settings into a **new take** next to the song (a CPU job on the server, ffmpeg, a few
  seconds; no GPU): its `audio.wav` is the mix, and its stems are the stems as you set them (before the master
  limiter). It keeps the song's licence. Downloads of that take are the mix; the original stays as it was. Opening the
  mixer on a mixed take mixes the original stems again, starting from the saved settings.
- **Meters**: every stem and the master show their level while playing (after the fader, EQ and balance; the master
  after the limiter). Red means the signal is at full scale.
- **Loop a part**: plays 8 s from the playhead over and over (all stems in step); **Start here** and **End here** move
  the loop's ends to the playhead. The region shows on the position bar. Click again to play through.
- **Undo / Redo** (Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y while a mixer control has focus): every change, including Reset to
  the original and going to a snapshot; one slider drag is one step. Up to 100 steps, for as long as the mixer is open.
- **Snapshots**: keep the current settings under a name (*Mix 1*, or your own) and go back to any of them with one
  click; up to 20 per song. They are kept in this browser (or this desktop app), not on the server: to keep a mix
  for everyone, use Save settings.

## API

Scope `sound`. Types and the shared rules: `packages/shared/src/music-mix.ts`.

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/music/{id}/mix` | `job_id`, `source_job_id` (a mixed take points at its song), `stems` (`[{name, label, url}]`: `vocals`, `instrumental`, and `drums`, `bass`, `other`, `piano`, `guitar` where a song has them), `original_url`, `mix` (saved, or the defaults), `saved`, `renders` (takes made from it, newest first), `presets`, `bands`, `limits`, `needs` (why it cannot be mixed yet, or null) |
| PUT | `/v1/music/{id}/mix` | `{mix: {stems: {vocals: {gain_db, mute, solo, pan, eq: {low_db, mid_db, high_db}}, ...}, master_db, limiter}}`. Fields left out keep their defaults; an unknown stem or a value out of range is 422 naming the field (`param`, e.g. `mix.stems.vocals.gain_db`). 409 without stems |
| DELETE | `/v1/music/{id}/mix` | Forget the saved settings (rendered takes stay) |
| POST | `/v1/music/{id}/mix/render` | `{mix?, name?}`: saves the mix when sent, then renders it: 202 with the new take (`engine: "mix"`, `source_job_id`, `parent_id` = the song, default name "<song> (mix)"). Everything muted is 422 `param: mix.stems`. Refused in incognito |

```sh
curl -s $MOONPIE_URL/v1/music/$SONG/mix/render -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"mix": {"stems": {"vocals": {"gain_db": 3, "eq": {"mid_db": 3, "high_db": 1.5}}, "instrumental": {"gain_db": -2}}}}'
```
