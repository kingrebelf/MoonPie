# Voice profiles

A voice profile is a cloned voice made of many recordings instead of one: sentences read aloud, free talk, and, if
you want songs in that voice, singing. Every recording is checked and cleaned on its own, you choose which ones to
keep, and the kept ones are used together: for speech, for singing, for the singing range, and to train a voice
model. It is still an ordinary cloned voice (`v…` id): the Voice studio, scripts, the avatar, agents and the Music
page pick it like any other. API: [Voice profiles](API.md#voice-profiles). Measurements behind the choices below:
[benchmarks/voice-cloning.md](benchmarks/voice-cloning.md).

## Making one

Voice studio → **My voices** → **New voice profile** (web and desktop): give it a name, confirm you have the right
to use the voice, and the **guided session** starts. It walks you through:

| Step | What to do | Why |
|---|---|---|
| Read sentences (4, plus 4 optional) | Read each sentence on screen in your normal voice | Phonetically varied speech; the words are checked against the sentence |
| Talk freely (optional) | About 30 s on anything | Natural rhythm and intonation |
| Sing a scale (optional) | On "ah", from your lowest comfortable note up to your highest and back | Your range: lowest and highest notes |
| Hold a low, a middle and a high note (optional) | About 4 s each | Steady notes across the range |
| Sing a verse (optional) | The verse shown (public domain) or any song you know, 20 to 60 s | How you really sing: the reference songs are sung from |

Switch **Include singing** off for a speaking-only voice. Each take is sent as soon as you stop, and the check comes
back in a few seconds; record it again, skip an optional step, or go on. **Add files** takes uploads instead (several
at once; say whether they are speech or singing). An existing single-recording clone becomes a profile the first time
you add a recording to it: its recording is kept as the first one.

**Microphone and takes** (here, in the one-recording clone and in the avatar recorder; web and desktop): when the
computer has more than one microphone, pick it beside the level meter (the avatar recorder also picks the camera, and
the live avatar uses the same choice); it is remembered in this browser. After each take a **local level check** says
when it was very quiet, silent or clipped. In the web guided session a silent or clipping take is held back with
**Send anyway** instead of going to the server at once. The **last three takes** of a step stay listed: listen to each
and **Use this take** to send an earlier one instead.

Speak or sing alone, close to the microphone, in a quiet room with little echo, without music. For singing from a
finished song, split off the vocals first (the Music page's stem splitter) and add the vocal stem.

## What each recording goes through

On the voice worker (op `check_sample`, a few seconds per recording):

1. **Measured as it came:** clipping (share of samples at full scale), peak level, the noise floor and the voice's
   level, so the signal-to-noise ratio.
2. **Trimmed:** silence cut from the start and end; in speech, pauses longer than 0.7 s are shortened to 0.35 s
   (singing keeps its rests). At most 120 s are kept: several shorter recordings work better than one long one.
3. **Cleaned:** rumble cut (70 Hz for speech, 50 Hz for singing, so a bass keeps his low notes); noise reduction
   (ffmpeg `afftdn`, tuned to the measured noise) when the voice is less than 30 dB above the background, or always
   or never if you say so; loudness evened out to -20 LUFS. Speech is kept at 24 kHz, singing at 44.1 kHz, mono.
4. **Transcribed** (faster-whisper large-v3-turbo); for a read sentence, the word error rate against it.
5. **Pitch-tracked** (pYIN): the notes sung or spoken, how long on each.
6. **Scored** 0 to 100 %, with each problem in plain words:

| Problem | When | Kept? |
|---|---|---|
| Silent | Less than 0.5 s of voice | No |
| Too short | Under 2 s once trimmed | No |
| Clipping | Over 0.5 % of samples at full scale (0.05 %: a warning) | No (warning: yes) |
| Noisy | Voice less than 10 dB above the background (18 dB: a warning) | No (warning: yes) |
| Quiet | Peak below -30 dBFS | Yes, with a warning |
| No speech | No words recognised in a speech recording | No |
| Words do not match | Word error rate over 35 % against the sentence shown | Yes, with a warning |
| No sung notes | Under 1 s of pitch in a singing recording | No |
| Too long | Cut at 120 s | Yes, with a warning |

A recording that is not kept stays in the list (greyed): turn **Keep** on to use it anyway, or delete it. Without the
voice worker the recording is only trimmed and evened out on the server ("not checked").

## How the recordings are used

**Speaking.** Every kept speech recording goes to the engine, best first (quality, then length; at most 40 clips or
300 s):

- **CosyVoice 3** (when its worker is installed, the profile's engine on Auto): it clones in its zero-shot mode from
  the most typical recording (3 to 15 s, closest to the voice's average) with its transcript, and describes the
  speaker by the mean embedding of all recordings. This was the closest of everything measured.
- **Chatterbox** (otherwise, or when you pick it): its two speaker embeddings are averaged over all recordings and its
  prompt comes from the most typical one. Its emotion sliders keep working.
- IndexTTS-2 reads the single reference; the avatar and the `/sample` file get the best speech joined into one 20 s
  reference.

**Singing.** When a song is sung in the voice (Music page → *Sing in a library voice*, `singer_voice`):

- The **sung reference** (the best singing, songs first, up to 25 s) is the voice Seed-VC copies. A profile without
  singing sings from its speech, as single-recording clones always did (each step of that is less close, measured).
- With a **voice model** (below) the song is sung by the model trained on your recordings, with the mean style of
  your sung recordings.
- The song is moved into your **range** (with pitch on Auto). *Into my range: auto* moves the vocal by whole octaves
  when the line then fits between your lowest and highest notes (the band stays as it is); when it does not, the whole
  song moves to a new key, the backing track transposed by the same interval with Rubber Band, so it stays in tune.
  *Octaves only*, *Move the whole song* and *Don't move it* force one way. A new song asked for in a voice with a
  measured range is also written for that voice type (soprano, alto, tenor, baritone, bass) unless you chose one.

The new vocal is matched to the original vocal's level section by section and the master is limited, and every song
with stems can be rebalanced by hand: [MUSIC-MIXER](MUSIC-MIXER.md).

## The singing range

From the kept sung recordings: the **lowest and highest notes** you held for at least a quarter of a second in all
(a crack or a stray note more than 3 semitones away from the rest does not count), and the **comfortable part**
(where 70 % of your singing sits, the 15th to 85th percentile), shown on a keyboard with the notes you sang most
brightest, and the nearest voice type. A speaking voice lower than any sung note extends the low end by up to 4
semitones. With speech only, the range is **guessed** (marked so): about 5 semitones below your speaking pitch to an
octave and a half above it.

## Voice models

**Train a voice model** (in the profile, or on the web in Training studio → Overview → *Voice models*) fine-tunes Seed-VC's singing
model on your kept recordings, on the music-voice worker's GPU. It needs 60 s of kept recordings
(`train_min_seconds`); sung ones matter most. By default it trains about 20 passes over the recordings, 100 to 1,500
steps: on a V100 about 1 step a second, so 2.5 minutes of singing trains in about 2.5 minutes (plus a minute to start).
It needs about 9.4 GB of free GPU memory besides the worker's 2.4 GB and refuses to start without it. The model
(about 0.4 GB) is used for every song sung in the voice until you train again or forget it. When recordings change
afterwards the profile says so (*stale*): train again to include them. Longer training is not better: on a 2.5-minute
session, 600 steps sounded further from the singer than no training at all.

The voice model is used for singing only: after speech it brought the voice barely closer and made the words less
clear. For speech there is the speech model below.

## Speech models

**Train a speech model** (in the profile, or Training studio → *Voices & images*) teaches Chatterbox (English) how
this person talks: rhythm, accent and delivery that zero-shot cloning misses. It trains a small LoRA (rank 16) on the
attention and MLP layers of Chatterbox's speech-token model (T3), on the voice worker's GPU (`voice` pool model, op
`finetune_speech`). It needs 60 s of kept **speech** (`SPEECH_TRAIN_MIN_SECONDS`); 2 to 5 minutes of read speech is
where it starts to sound like the person. Long recordings are cut into pieces of up to 20 s with Whisper's word
times; each piece is trained on its text (the sentence that was read when the word error rate is 0.15 or less, else
the transcript). About 15 passes, 100 to 1,500 steps (fp16, batch 1, 4 accumulated). The adapter is about 25 MB,
merged into the worker's own copy of the model only while that voice speaks (`speech_model: false` in a speech request
turns it off), and dropped again for other voices. Train again after adding recordings (*stale*); *Forget the model*
deletes it (`DELETE /v1/audio/voices/{id}/model?target=speech`).

**Reading scripts.** In the guided session, *Write a reading script* asks the chat model for 3 to 15 minutes of
lines to read (mixed, conversation, narration or expressive; about 12 lines a minute, with a short note on how to
read each), added as extra read-aloud steps of four lines. Each take is checked against its lines like the built-in
sentences, so the speech model trains on the exact words. `POST /v1/audio/voices/scripts` `{minutes, style, topic?,
language?, model?}` → `{lines: [{text, note}], seconds, model}` (scope `voice`, uses the LLM library).

## Readiness

The profile says how far along it is and what would help:

- **Speech:** none, basic (under 20 s kept), good (20 to 60 s), great (a minute or more). More than 30 s barely
  changed the measured similarity; variety (several recordings, different moods) and clean recordings matter more.
- **Singing:** none, from speech only, basic (under 30 s sung), good, great (90 s sung or a voice model).

## Limits, privacy and settings

A profile belongs to whoever made it, like any clone (admins see all). The consent confirmation is stored with it.
Recordings live with the voice (`outputs/avatar/voices/<id>/samples/`), are removed with it, and are never sent
anywhere else. Adding recordings and training are off in incognito. Every change is in the audit log.

| Setting (`generators.voices.profiles`) | Default | Meaning |
|---|---|---|
| `max_samples` | 60 | Recordings one voice may hold |
| `samples_per_hour` | 120 | Recordings one key or user may add in an hour |
| `train_min_seconds` | 60 | Kept seconds needed before a voice model can be trained |
| `train_steps` | null | Training steps when the request names none; null: about 20 passes |
| `reference_seconds` | 20 | Seconds of the best speech joined into the single reference file |
| `max_upload_mb` | 40 | Largest recording |
| `speech_engine` | `auto` | `auto`: a profile speaks with CosyVoice 3 when it is installed; `chatterbox`: always Chatterbox |

Only clone voices you have the right to use.
