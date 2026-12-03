# Translate a clip or a song

"Translate…" makes a finished speech clip or song again in another language. The result is a **new** item next
to the original ("Good morning (Spanish)", "Moon (French)"), linked to it by `parent_id`. The original is never
changed or overwritten.

Where: the **⋯** menu of every finished clip and song in the Studio gallery (web and desktop), the job's details
(drawer on the web, Details dialog on the desktop), and the translate button of a Voice studio take. API:
[API.md, Translate](API.md#translate).

## What happens

**Speech.**

1. The text of the clip is taken (its markup, such as `[pause 300ms]`, is left out). A clip with no text is first
   transcribed by faster-whisper (the voice worker's `stt` op).
2. A language model of the pool (the default one, Qwen 27B on this server) translates it as spoken text of about
   the same length.
3. It is spoken in the target language **with the same voice**. A cloned voice is spoken cross-lingually by an
   engine that clones in that language (see the table below); a built-in voice uses its own engine when it can.
   Speed, pitch, tone, gain, loudness and seed are kept; the emotion settings of the original engine are kept while
   the engine stays the same family.

**Songs.**

1. The lyrics as sung are taken (an ACE song whose lyrics its LM wrote keeps them in its result). A song that has no
   lyrics on record (a song you uploaded and had sung in a library voice) is transcribed from its vocals first. An
   instrumental has no words: it cannot be translated, and the Studio says so.
2. The language model adapts the lyrics **as singable lyrics, not literally**: one sung line per original line,
   each within about 1-2 syllables of the original with stresses on similar beats, section tags (`[Verse]`,
   `[Chorus]`) kept, choruses repeated identically, rhyme where the original rhymes. Beside every sung line it gives
   the literal meaning in the original language, and the Studio shows both syllable counts (a line that is off by
   more than 2 is highlighted).
3. The song is made again with the same style, BPM, key, metre, seed and singer settings:
   - **Cover** (default for ACE-Step songs and uploads): ACE-Step's cover task over the original audio with the new
     lyrics. It keeps the structure and, as far as the model allows, the melody. "Melody" in the dialog is the cover
     strength (close ↔ free, default 0.5). ACE-Step is told the lyric language (`language`, its `vocal_language`).
   - **Make it again** (default for LeVo songs in a LeVo language): a fresh generation by the same engine with the
     same settings and seed: a new melody, the same song otherwise.
4. A song that was sung in a cloned library voice is remade from its source song and then sung again in that voice
   (Seed-VC), like the original.

**Review first or go.** "Translate now" does everything in one step: the new item appears at once, first
"translating", then "waiting for the worker". "Edit first" shows the translation (and, for songs, the line-by-line
table) to read and change; "Make it" then makes exactly that text.

## Languages per model

Only what each model can really do is offered, from each model's own list:

| Model | Languages | Source of the list | Clones |
|---|---|---|---|
| Kokoro | English, Spanish, French, Hindi, Italian, Portuguese (6) | its pipelines installed with the voice worker | no |
| Chatterbox | English | English-only model | yes |
| Chatterbox Multilingual | Arabic, Chinese, Danish, Dutch, English, Finnish, French, German, Greek, Hebrew, Hindi, Italian, Japanese, Korean, Malay, Norwegian, Polish, Portuguese, Russian, Spanish, Swahili, Swedish, Turkish (23) | chatterbox-tts 0.1.4 `SUPPORTED_LANGUAGES` | yes |
| CosyVoice 3 | Chinese, English, Japanese, Korean, German, Spanish, French, Italian, Russian (9) | Fun-CosyVoice 3 model card (it clones cross-lingually) | yes |
| IndexTTS-2 | Chinese, English | model card | yes (only) |
| ACE-Step 1.5 XL | 50: Arabic, Azerbaijani, Bengali, Bulgarian, Cantonese, Catalan, Chinese, Croatian, Czech, Danish, Dutch, English, Finnish, French, German, Greek, Haitian Creole, Hebrew, Hindi, Hungarian, Icelandic, Indonesian, Italian, Japanese, Korean, Latin, Lithuanian, Malay, Nepali, Norwegian, Persian, Polish, Portuguese, Punjabi, Romanian, Russian, Sanskrit, Serbian, Slovak, Spanish, Swahili, Swedish, Tagalog, Tamil, Telugu, Thai, Turkish, Ukrainian, Urdu, Vietnamese | `acestep/constants.py` `VALID_LANGUAGES` | — |
| LeVo 2 | Chinese, English, Spanish, Japanese | SongGeneration README model table ("zh, en, es, ja, etc."; only the four named are offered) | — |

`GET /v1/translate/languages` lists the same, with which models are installed on the server.

**Go-betweens.** When the original model cannot do the language, another engine of the same studio stands in and
the dialog says so ("Go-between"):

- a clip in a cloned voice: Chatterbox (English only) → Chatterbox Multilingual, same voice; CosyVoice 3 and
  IndexTTS-2 → Chatterbox Multilingual for their missing languages (IndexTTS-2's emotion sliders are not carried
  over), then CosyVoice 3, then IndexTTS-2;
- a clip in a built-in voice: Kokoro's own pipeline for its six languages (same voice; for a native accent pick a
  voice of that language), otherwise Chatterbox Multilingual with its own voice;
- a Kokoro blend: only Kokoro's languages;
- a LeVo song in a language LeVo does not sing: an ACE-Step cover (it stays personal use only, like the original).

The languages a model can never reach are simply not in the list (a cloned voice cannot be spoken in Vietnamese, for
example: no installed engine clones in it).

## For other studios (reusable pieces)

The avatar studio's translate (talking-head videos: translated script → cloned voice → lip-sync again) builds on the
same pieces. Their interfaces are stable:

| Piece | Where | What it is |
|---|---|---|
| `TranslateService.translateSource(principal, input)` | `apps/server/src/generators/translate.ts`, reached as `api.translator` (and `GeneratorsExtension.translate`) | The translation step. `input`: `language` and one of `text`, `segments` (`TimedSegment[]`: `start`, `end`, `text`, `speaker?`) or `job_id` (a finished clip or song: its text, transcribed when it has none); optional `from`, `kind` (`speech` default, `video`, or `song` for singable lyrics), `style`, `incognito`, `signal`. Answers `TranslatedSource`: `text`, `source_text`, `source_language`, `segments` (same timing and speaker, each line translated to fit its time; batches of 40 lines, one retry when an answer does not line up), `lines` (songs), `model`. Runs the pool's language model as the principal |
| `POST /v1/translate/text` | route, scope `voice`, `sound` or `avatar`, plus `llm` when the body carries `text` or `segments` | The same step over HTTP (body as `input` above, without `incognito`/`signal`) |
| `voiceEngineForLanguage(source, language, installed, requested?)`, `voiceTranslateTargets(source, installed, from)`, `modelLanguages(id)`, `TRANSLATE_MODELS`, `languageName(code)` | `packages/shared/src/translate.ts` | The languages per model and the engine (or go-between) that speaks a language for a built-in, cloned or blended voice |
| `TranslateDialog` (with a `TranslateHost` adapter), `TranslateLanguagePicker`, `TranslationLines` | `@moonpie/ui/translate` | The "Translate…" dialog (its `kind` may be `video`: "lip-synced again"), the picker alone (targets, go-between note) and the sung-lines table |

## Limits and notes

- The language model is used on your behalf, queued and counted like a chat request. Keys need the `voice` scope
  (clips) or `sound` (songs); no `llm` scope is asked for.
- A translated clip is at most 4096 characters, translated lyrics at most 8000 (LeVo reads about 2000).
- Narrations (long texts and scripts, `/v1/audio/narrations`) are not translated by this action yet: translate the
  script and speak it again.
- Faster-whisper gives the whole text, without timings, so a transcribed clip keeps no line timing.
- A cover is the model's re-performance, not a dub: the melody is kept "as far as the model allows" and some lines may
  be phrased differently; try the Melody setting or another seed when it drifts.
