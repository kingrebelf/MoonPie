# Voice studio

The Voice tab of the Studio (web: `/studio/voice`) turns text into speech. You can use the built-in voices, clone a
voice from a recording, blend built-in voices into a new one, and shape the delivery with emotion presets and
sliders. Everything on the page goes through the public API (`POST /v1/audio/speech`, `/v1/audio/narrations`,
`/v1/audio/voices`), so a script can do the same things ([API](API.md#voice-studio)). Long texts and scripts with a
voice per speaker are made as one recording ([Scripts and long narration](#scripts-and-long-narration)), and a take can
play while it is still being made ([Play as it generates](#play-as-it-generates)).

The same voice worker also listens. In the web chat, the **mic** button next to the message box records you (click
to start, click again to stop, Esc to cancel; up to 5 minutes) and puts the words in the box for you to check before
sending. The **speaker** button under an answer reads it aloud with the default voice (code blocks are skipped).
Both need the `voice` scope and the voice worker; the mic also needs a browser that may use the microphone (https or
localhost). Neither keeps anything: the recording and the read-aloud audio are deleted on the server as soon as they
are used. Scripts can do the same with `POST /v1/audio/transcriptions` ([API](API.md#speech-to-text)).

## The engines

| Engine | Good for | Voices | What you can change | Licence |
|---|---|---|---|---|
| **Kokoro** (fast) | Narration, UI lines, long text | Up to 54 built-in voices in 7 languages (the 36 of the built-in list work without internet once their files are cached), and blends of them | Speed, accent (language), blend, pitch, brightness, volume, emphasis and pronunciation (English) | Apache-2.0 |
| **Chatterbox** (expressive) | Acting, emotion, cloned voices, English | Its own default voice, and every cloned voice | Emotion intensity, pace and grip, variation, sampling, seed, plus speed, pitch, brightness, volume | MIT |
| **Chatterbox Multilingual** | Cloned voices in 23 languages | Its own default voice, and every cloned voice | The Chatterbox dials and the language. The emotion dial does much less than in the English model | MIT |
| **CosyVoice 3** (optional worker) | Emotion and style by a written instruction, vocal sounds, 9 languages and Chinese dialects | A default voice, and every cloned voice | A style instruction, vocal tags, speed, pitch, brightness, volume | Apache-2.0 |
| **IndexTTS-2** (optional worker, non-commercial) | Named emotions with sliders | Cloned voices only | Eight emotion values, a described emotion, or the emotion of another of your voices; strength; sampling | Non-commercial only (see below) |

The engine is chosen for you unless you pick one: a cloned voice uses Chatterbox (a [voice profile](VOICE-PROFILES.md)
uses CosyVoice 3 when that worker is installed, since it clones a profile closest), a blend always uses Kokoro, and a
built-in voice uses Kokoro. Any cloning engine can speak with any cloned voice. An engine whose worker this server
does not have is shown greyed out, with the reason. The badge next to the voice picker shows which one will speak.

Chatterbox marks its output with Resemble AI's inaudible Perth watermark (the library does this itself).

**IndexTTS-2 is for non-commercial use only.** It needs the MaskGCT semantic codec, which is licensed CC-BY-NC-4.0,
and the bilibili licence of IndexTTS-2 itself forbids using its output to improve other AI models (except
non-commercial ones) and excludes high-risk uses. The installer leaves it off; the studio shows this before you
first use it and asks you to confirm.

## Emotion

The presets are named bundles of the real settings, not a separate model. On Chatterbox each preset sets every value
below; Kokoro has no emotion parameters, so there a preset only changes speed, pitch, brightness and volume.

| Preset | Emotion intensity | Pace and grip | Variation | Speed | Pitch | Brightness | Volume | What it really does |
|---|---|---|---|---|---|---|---|---|
| Neutral | 0.5 | 0.5 | 0.8 | 1.0 | 0 | 0 | 1.0 | The engine defaults |
| Warm | 0.6 | 0.45 | 0.75 | 0.97 | 0 | -0.3 | 1.0 | A little more feeling, slower, softer highs |
| Calm | 0.3 | 0.5 | 0.6 | 0.92 | -0.5 | -0.15 | 0.9 | Less emotion, steadier, slower, lower and darker |
| Excited | 1.0 | 0.35 | 0.9 | 1.08 | +1 | +0.2 | 1.1 | High emotion, livelier, faster, higher, brighter |
| Serious | 0.35 | 0.6 | 0.55 | 0.95 | -1 | -0.1 | 1.0 | Low emotion, tight guidance, slower and lower |
| Whisper-ish | 0.25 | 0.5 | 0.6 | 0.9 | 0 | +0.45 | 0.55 | **Not a real whisper** (neither engine can whisper): calm, quiet and bright so it sounds breathy |
| Dramatic | 1.3 | 0.3 | 0.9 | 0.95 | 0 | 0 | 1.1 | Very high emotion with low guidance, the Chatterbox authors' advice for drama |

The sliders, in plain words:

- **Emotion intensity** (Chatterbox `exaggeration`, 0 to 1.5): flat to theatrical. Above 1 it can get unstable;
  high values also speed speech up.
- **Pace and grip** (`cfg_weight`, 0 to 1): how tightly the voice follows the text and the reference voice. Lower is
  slower and looser; pair low grip with high emotion for drama.
- **Variation** (`temperature`): how different each take is.
- **Advanced sampling**: top-p, min-p and repetition penalty (raise the penalty if a take stutters or loops).
- **Speed**: Kokoro speaks faster or slower itself; Chatterbox audio is time-stretched afterwards (pitch kept).
- **Pitch** (semitones), **Brightness**, **Volume**: applied after the engine, on both.
- **Seed**: Chatterbox picks its speech at random; the same seed and settings give the same take again.

Measured on a V100 with a cloned voice and the same seed and sentence (`calm` / `neutral` / `dramatic` settings):
6.3 s / 5.4 s / 5.8 s long, mean level -22.4 / -21.6 / -16.7 dBFS, median pitch 117 / 119 / 160 Hz. The dramatic take
is clearly louder and higher; the calm one slower.

### Emotion on the other engines

- **Chatterbox Multilingual**: the same sliders and presets as Chatterbox, plus a language. Measured with a cloned
  voice: calm, neutral and dramatic differ much less (5.6 / 5.4 / 6.2 s, the same level, 129 / 125 / 123 Hz) than on
  the English model.
- **CosyVoice 3**: a written instruction instead of sliders. The ones it was trained with work best (buttons in the
  panel): very happy, very sad, very angry, as loudly as possible, a very soft voice, as slowly or as fast as
  possible, and Chinese dialects (Cantonese, Sichuanese...). Other wording is best-effort. Presets send an
  instruction: Excited and Whisper-ish use trained ones (very happy, very soft voice); Warm, Calm, Serious and
  Dramatic send plain English instructions, which work less reliably. Vocal tags in the text: `[breath]`,
  `[laughter]`, `[sigh]`, `[cough]`, `<strong>words</strong>` (and `*word*` becomes `<strong>word</strong>`).
- **IndexTTS-2**: eight sliders, 0 to 1: happy, angry, sad, afraid, disgusted, melancholic, surprised, calm (IndexTTS-2
  softens some labels and keeps their sum at most 0.8, as its own interface does). Or describe the emotion in words,
  or pick another of your voices whose recording sets the emotion. "Emotion strength" scales it. Presets set the
  sliders (Excited = happy 0.8 + surprised 0.3, Calm = calm 0.8, Dramatic = angry 0.4 + sad 0.3 + surprised 0.3...).

Measurements of CosyVoice 3 and IndexTTS-2 on a GPU are still to be done.

## Takes

"Takes" makes 1 to 4 versions of the line at once, each with its own seed, side by side. Keep the one you like (it is
starred in the history), regenerate one with a new seed, or load a take's settings and seed back into the form to
tweak it. Takes differ on Chatterbox, Chatterbox Multilingual, CosyVoice and IndexTTS-2; Kokoro reads a line the same
way every time.

## Play as it generates

Turn on **Play as it generates** (under Takes, for one take at a time) to hear the first sentences while the rest is
still being spoken. The server sends each part of the text the moment the engine has spoken it, and the page plays
the parts back to back. When it is done the take is kept as a WAV file (other formats from the download menu are made
again with the same seed). Loudness evening and silence trimming are skipped for these takes: they need the whole
take at once.

## Scripts and long narration

Switch the form to **Script & long text** for anything longer than one take (up to 100,000 characters, roughly two
hours of speech) or with more than one voice. It is made as a background job and comes back as one audio file.

- **Several voices** (on): write a script. A line starting with a name and a colon is said by that speaker, and so are
  the lines after it, until another speaker is named:

  ```
  The rain had not stopped for three days.

  Ava: Did you hear that?
  Ben: Hear what? [pause 400ms] I only hear the rain.
  Ava: Exactly. The rain stopped.

  [voice] And for the first time in three days, it was quiet.
  ```

  `[voice:Ava]` on a line of its own does the same as `Ava:`; `[voice]` (or `Narrator:`) goes back to the narrator.
  Lines starting `#` are notes and are not read. Names are 1 to 4 words, each starting with a capital letter, so
  "Remember this: ..." or "10:30" is read as text. At most 12 speakers.
- The **cast list** shows every speaker the script names, with a colour, how many lines they have, a voice picker and a
  sample button. A speaker left on "Same as the narrator" speaks with the voice picked in the Voice section, which also
  reads the lines with no speaker. The engine, emotion and Advanced settings apply to everyone (each speaker on the
  engine that fits their voice: Kokoro for built-in voices and blends, Chatterbox for clones).
- **Pause between speakers** (default 350 ms) also goes between paragraphs.
- **Several voices** off: one voice reads the whole text, however long (an article, a chapter). Blank lines become short
  pauses. The markup of [Writing the text](#writing-the-text) works in both.

The text is cut into parts at sentence ends (at most 3,500 characters each, one speaker per part). Each part is spoken
as its own job, two at a time, and long Chatterbox parts are still shared across GPUs; then the server joins them
into one file in the format, sample rate and loudness chosen under Advanced. The card in the main column shows a strip
of the parts coloured by speaker as they are spoken, and the finished recording with a player and a download button.
With **Play as it generates** on, the parts play in order as soon as each is ready. Cancel stops the job and the parts
still waiting.

The same is in the desktop app's Studio (Voice tab, **Script & long text**); its finished recordings appear in the
history.

## Writing the text

The insert buttons above the text box add these tags (turn the markup option off under Advanced to have them read
as plain text):

| Write | Effect |
|---|---|
| `[pause]`, `[pause 300ms]`, `[pause 1.5s]` | Silence (default 500 ms, at most 5 s; a number without a unit is milliseconds) |
| `[speed 1.2]` ... `[speed 1]` | The text after it at 1.2 times the speed (0.5 to 2), until the next `[speed ...]`; `[speed]` resets |
| `*word*` or `**some words**` | Emphasis. Real on Kokoro English voices (a stress mark the phonemiser honours) and on CosyVoice (`<strong>`); elsewhere the stars are removed |
| `[breath]`, `[laughter]`, `[sigh]`, `[cough]` | Vocal sounds, CosyVoice only (elsewhere left out with a warning) |
| `[Kokoro](/kˈOkəɹO/)` | A pronunciation in Kokoro's phonemes (Kokoro English only; elsewhere the word is read) |
| any other `[word]` | Left out, with a warning (it is never read aloud) |

Punctuation still works as usual: a comma or full stop gives a short pause, `...` a longer one, `!` and `?` change the
melody (especially on Chatterbox).

## Clone a voice

For the closest clone, and for singing in the voice, make a **voice profile** instead (**My voices → New voice
profile**): several recordings, speech and singing, each checked for noise, clipping, length and words, with a guided
session that has you read sentences, sing a scale, hold notes and sing a verse. The profile measures your singing
range and can train a voice model for songs. Everything about it: [VOICE-PROFILES](VOICE-PROFILES.md). Any clone
becomes a profile when you add a recording to it (the actions menu of a voice → *Recordings, range and voice model*).

The quick way, one recording: open **My voices → Clone a voice**:

1. Upload a recording (WAV, MP3, M4A, OGG, WebM, FLAC; at most 40 MB) or record one in the browser. The recorder shows
   a short script to read and a level meter; speak at a normal distance in a quiet room.
2. Give it a name (and, if you like, a description, language and tags).
3. Tick **I have the right to use this voice**. A clone is refused without it; the confirmation is stored with the
   voice.
4. The server cleans the recording: rumble cut, silence at the start removed, long pauses shortened, loudness evened
   out, mono 24 kHz, at most 20 s kept. At least **5 s of speech** must be left; **10 to 20 s** clones best
   (Chatterbox listens to the first 10 s).
5. Play the test sentence, then use the voice.

You can also make a clone from a line in the history (a stretch of a finished speech job), or from what you said to
the avatar during a call. The avatar and the Voice studio share one voice library: a voice made in one shows up in
the other.

Your clones and blends are yours: another account or API key cannot see, use, rename or delete them (admins can see
all). There are limits per account: 30 voices kept and 20 new voices an hour by default (`generators.voices` in the
config). Creating and deleting voices is written to the audit log.

## Blend voices

**Blends → Blend voices** mixes 2 or 3 built-in Kokoro voices by weight (their style vectors are averaged with those
weights) and saves the result as a named voice. Measured: a 50/50 blend of `af_heart` (191 Hz median pitch) and
`am_michael` (117 Hz) speaks at 155 Hz. The accent (language) of a blend can be set too.

## In the desktop app

The desktop Studio's Voice tab does the same through the app (the key stays in the app's main process, never in
the page):

- **Blend voices** (next to *Clone a voice*): pick 2 or 3 built-in voices, set their weights (a coloured bar shows
  each one's share), press *Hear it* to try it, then name and save it.
- **Saved voices**: your clones and blends, with a search box once there are six or more. Click a voice to speak
  with it. The buttons on each row play a sample, open its **details** (kind, engine, owner, consent and when it was
  given, where the recording came from, seconds of clean speech, dates, a blend's mix), **edit** it (name,
  description, language, tags; for a blend also its accent and mix) and **delete** it.
- **Select** ticks several of your voices at once and deletes them together after one confirmation.
- **New voice profile** (next to *Clone a voice*): name the voice, confirm you have the right to use it, and choose
  whether it should sing. The guided session then walks you through sentences to read, free talk and, for singing, a
  scale from low to high, three held notes and a verse. Each take is checked on the server (noise, clipping, length,
  words, notes) and the result is shown before the next step; optional steps can be skipped.
- **Recordings** (mic button on each of your saved clones): every recording with its quality, problems and
  transcript, a Keep switch, play and delete, and uploads of speech or singing. The same dialog shows the singing range
  (lowest and highest note, comfortable range, voice type, marked as estimated when it comes from speech only) and the
  voice model, with **Train a voice model** once enough audio is kept, and **Forget the model**.

Only your own voices show the edit and delete buttons; the server checks the owner again on every change. While the
Studio is incognito, blending, editing and deleting are turned off (saved voices are kept on the server).

## Output

Format (MP3, WAV, FLAC, Opus, AAC), sample rate (8 to 48 kHz; Opus always 8/12/16/24/48 kHz), loudness normalisation
to a target (default -16 LUFS, one ffmpeg `loudnorm` pass), silence trim at the start and end, and the pause between
the parts of a long text. The download menu of a take can fetch it in another format.

## Translate a clip

**Translate…** (a take's translate button, or a clip's ⋯ menu and details) makes the same line in another language
as a new clip, in the same voice: the text is translated by the server's language model (or transcribed first when
there is none), then spoken by an engine that speaks that language; a cloned voice stays cloned (Chatterbox
Multilingual, CosyVoice 3 or IndexTTS-2, whichever can). "Edit first" shows the translation to change before it is
spoken. Languages per engine and the go-betweens: [TRANSLATE.md](TRANSLATE.md).

## Agents and chat use your voices too

The voices you clone or blend here are also open to your agents (Agents page, desktop sessions) and to chat with
media tools on. They only ever see your own voices and shared ones, never another user's.

- `list_voices` shows your library and the built-in voices.
- `generate_speech` speaks in a library voice given by id or by its name ("read it in Grandad's voice").
- When the server has the voice-swap model, `generate_music` can sing a new song in one of your cloned voices
  (`singer_voice`), and `voice_swap` sings a song you already made in one. A voice profile sings from its own singing,
  in its range, with its voice model when it has one ([VOICE-PROFILES](VOICE-PROFILES.md#how-the-recordings-are-used)). Both versions are kept, and the sung one
  keeps the licence of the song it came from.

Only use voices you have the right to use. Details: [AGENTS.md](AGENTS.md#media-tools).
