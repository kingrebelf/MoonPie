# Live mode

Open **Live** to message an agent directly. Turn on voice to talk with a character in the same thread.
**End voice** returns to typing and leaves the agent running. The full answer and links stay in the chat.
**Stop** interrupts speech. **Stop the work** cancels the agent's current job.

Lookups for a specific site or product go directly to the background agent. If the voice previously refused
a lookup, asking it to give that task to the background agent can recover the preceding request. Results
depend on the enabled web tools and whether the site allows them to read the page. A failed fetch cannot
establish that an item sold out.

- Web app: **Live** in the side nav (`/live`, scope `agents`; speech also needs `voice`).
- Desktop app: **Live** in the rail. The agent runs on this computer (files, shell, browser, computer use, MCP and
  media tools) in the folder chosen on the Sessions screen, or in a temporary folder when none is chosen.

## Meetings

Choose **Meeting** in Live. Type right away, use **Start muted** to hear replies without opening the mic,
or use **Join by voice**. Add up to six different characters. Each keeps their own voice. Set a role on
each card or write a custom one, then choose a model or inherit the voice model. The background agent has
a separate model. The last setup is available when you choose Meeting again.

| Style | Who answers |
|---|---|
| Discussion | The opening speaker rotates. Others can add something new or pass. |
| Round table | Each participant takes one turn in order. |
| Consensus | Each participant weighs in, the first gets a rebuttal, then a closer summarizes the recommendation and any disagreement. |

Say “Pip, what would you change?” or click a face to direct the next question. Try “Rook and Sage,
hash it out” to hear just that pair. “You two” selects the first two seats. **Hash it out** sends the
idea in the composer, or refers to the previous discussion when the composer is empty. A consensus
round stops after at most eight turns. A missing reply prevents a summary from claiming agreement.

Speak over a reply, send a new message, press Escape or click **Stop** to interrupt. **End voice**
keeps the thread open for typing. In a meeting, choose **Background agent** before sending a task that
needs tools. Participants only discuss ideas. They cannot start jobs or approve actions. The agent's
result is available in the thread for the group to discuss.

Saved meetings reopen with their participants, roles, models and speaker labels in Chat on the web or
Sessions on desktop. Group discussion is excluded from personal memory extraction.

## Two dialogues at once

| Part | What it is | Where |
|---|---|---|
| Talker | The character. One streamed chat call per thing you say, thinking off, with the length guided by the Talkativeness dial. It ends its reply with `@@` lines that steer the worker. | `packages/ui/src/live/director.ts`, prompt in `personas.ts` (`talkerSystem`) |
| Worker | A normal agent session (web: in your **Live mode** project on the server; desktop: a local session). Briefs arrive as messages; later details arrive as steering messages while it runs. | the apps' backends (`apps/web/src/pages/live/backend.ts`, `apps/desktop/src/renderer/screens/Live.tsx`) |
| Narrator | The decision model: when to speak up about the work. A cheap rule first (`work.ts` `shouldNarrate`: never over anyone, at once for a finish or a question for you, routine progress only after a quiet spell), then a short model call that answers `SKIP` or one spoken line. | `director.ts` `narrate`, `personas.ts` `narratorSystem` |
| Memory keeper | After every few things you say, when the work finishes and when you hang up: lasting facts about you (name, what you do, preferences) are saved as `user` memories, the same per-user memory every agent session reads. | `director.ts` `keep`, `personas.ts` `MEMORY_KEEPER_SYSTEM` |

The `@@` lines of the talker (never spoken, never shown unless you open **Behind the scenes**):

| Line | Does |
|---|---|
| `@@start: <brief>` | Starts a new task (a new session the first time) |
| `@@add: <details>` | Steers the running task |
| `@@answer: <text>` | Answers the question the agent asked (`ask_user`) |
| `@@allow` / `@@deny: <why>` | Answers the agent's permission request |
| `@@stop` | Interrupts the agent |
| `@@remember: <fact>` | Saves a fact about you at once |

Questions and permission requests of the agent are also shown under the face with buttons.
Saying “stop all the work” directly interrupts the worker attached to this Live call. The director handles
that command locally, including when the worker is still opening its session. The work feed reports a
start only when the worker confirms it.

## Fast replies and interrupting

- **Phrasing.** The talker streams complete sentences or long clauses. It keeps short phrases together and avoids
  breaking at initials, titles and decimals. The speaker requests each piece as it arrives and schedules the audio
  in order. Speech-only substitutions turn text such as `60 Hz` into “60 hertz” without changing the transcript.
- **Listening.** A quiet nod acknowledges a longer turn. After 2.7 seconds without a response the voice may say
  one short thinking line. On a long turn it may acknowledge a breath pause. These sounds are spaced at least
  12 seconds apart. Quiet mode suppresses both.
- **Conversation.** The talker uses a line reading for each character and sees the expression changes from recent
  spoken lines during the call. It can brainstorm, tell a story or comfort someone directly. Only the worker
  has tools. If the talker outputs tool markup before speaking, the director can retry once before any work starts.
- **Interrupting.** Talking over the character, pressing **Stop** or Escape fades the current sound over about 35 ms and cancels the reply being written and any comment in flight. The microphone uses echo cancellation, and
  while the character talks a louder, longer sound is needed to count as you (`SpeechGate`), so its own voice does
  not cut it off. The transcript marks a cut-off line, and the character is told where it was cut.
- The time from what you said to the first spoken word shows in the corner of the stage.

## Faces

Six characters with their own way of talking, humour, rudeness, voice and face (`personas.ts`): **Rook** (blunt, dry,
will roast you), **Pip** (sunny and quick), **Vesper** (low, measured, sharp), **Nana Ruth** (calm and warm),
**Glitch** (chaotic, fast, sarcastic) and **Sage** (quiet, few words). You can switch character mid-call; the new one
picks up the same conversation and work.

A character is a tone, not a biography. They used to have backstories (an ex-demolition engineer, a noir detective
...) and the model kept talking about them and inventing more; now nothing in the prompt describes a past, and the
talker is told never to invent facts or stories about itself and to stay on what the user raised.

Each character has its own attitude defaults (Rook: blunt 90, sarcasm 70, warmth 25; Pip: energy 95,
warmth 95; and so on) and so does its voice: a Kokoro voice, a speed and a pitch shift in cents (Rook is am_michael
pitched down 105 cents, deep and rough; Glitch is pitched up).

Each face is a real-looking person: a sprite of 32 photos of the same person, drawn with ChatGPT image as two 4x4
sheets (`packages/ui/assets-src/live-faces/<id>.jpg` and `<id>-2.jpg`, made into `packages/ui/src/live/faces/*.webp`
by `scripts/gen-live-faces.py`, which crops them, brings every head to the same size and place (the sheets draw it up
to 10 % larger or smaller from cell to cell), tones them for ASCII and finds the mouth and eye areas). Sheet 1: neutral, listening, blink, the mouth shapes "ah", "oo", "ee" and mid-word, smile, laugh, smirk,
surprised, thinking, sad, angry, excited, side-eye. Sheet 2: skeptical, disgusted, scared, embarrassed, proud,
confused, pensive, eye-roll, smug, tender, determined, exhausted, shocked, giggle, sigh, wink.

The portrait uses the existing sprites as textures. `scripts/gen-live-landmarks.py` extracts 3D points for each
pose once at build preparation time. The browser needs neither Python nor a tracking model.

- `photo.ts` eases between expressions on the display clock. Idle states have a minimum dwell time. A speaking
  cue can interrupt that wait. Brief reactions such as a wink and a laugh relax even on a long sentence.
- `portrait.ts` projects one shared mesh for each frame. A blink moves the upper and lower lids. The jaw, chin
  and lips articulate together while the corners of the mouth retain the expression. The renderer shades only
  the six samples needed for each ASCII cell and blends glyph changes over about 23 ms.
- `speech.ts` measures loudness and spectral balance every 10 ms. The face follows playback time, adjusted for
  speed and output latency. Vowel shapes are estimates. With browser-only speech the face uses word boundaries
  and approximate syllable timing because the raw samples are unavailable.

## Sounding human

What makes speech sound like a person rather than a reader, and what Live mode does about it:

- **Timing.** The microphone waits for 0.75 seconds of quiet, or 0.55 seconds after a short answer.
  If you continue during transcription, the director can combine the two pieces. The speaker trims only quiet
  padding at the edges of each clip and preserves pauses inside it. It adds about 95 ms at a sentence boundary.
- **Noises.** A possible interruption lowers playback volume first. With speech playing, Live waits
  for 560 ms of voiced sound before cutting in. A shorter spoken interruption can still interrupt once
  transcribed. A brief isolated “E aí” from a throat clear is filtered when the browser and conversation
  appear to be outside Portuguese. Typed words are unaffected.
- **Questions.** The character asks one question at a time. If it echoes a question before answering,
  Live keeps the answer. Casual naming and opinion questions stay in the conversation.
- **Words.** Aim for concrete reactions, natural phrasing and callbacks that fit the moment. The attitude dials
  guide the character while leaving room for a quieter response to difficult news.
- **Sounds.** Expressions such as [sigh], [gasp] and [chuckle] have their own audio clips and face
  cues. They play on the same clock as speech. Captions describe the sound. If the clip cannot be
  loaded, Live shows the expression and caption silently. Text-to-speech receives dialogue only.
- **Prosody.** Each mood has explicit speed, pitch and gain settings. The speaker keeps a stable base pitch
  across a turn and leaves breathing to the voice engine.
- **Silence.** After its last line the character stays quiet until something new happens; if it asked a question it
  waits for the answer.

Kokoro voices the dialogue. Chatterbox Turbo generated short nonverbal takes offline using synthetic
Kokoro reference clips for the six characters. The selected takes are trimmed, level-matched, and stored
as base64 mono MP3s at 24 kHz in each character's JSON file under packages/ui/src/live/sounds.
The app loads each character's file on demand and caches decoded clips. The reaction library needs
no additional GPU memory on the server.

No GPU is needed for the face. To add or redraw a character, put new sheets in the same order in
`packages/ui/assets-src/live-faces/` and run `scripts/gen-live-faces.py` followed by
`scripts/gen-live-landmarks.py`. The second script lists its offline build dependencies. Run
`npm test -w @moonpie/ui -- test/live.test.ts` to verify the poses and speech controls.

## Models and history

**Voice model** controls dialogue and spoken summaries. The character still determines the sound of the voice.
**Background agent model** controls the session that handles typed requests and tools. Choose it before sending
the first job. Once the worker has started, choose **New** to use another model. These choices are saved in
the current browser for the signed-in user or on this computer for the selected desktop server.

Find previous Live conversations in **Chat** on the web or **Sessions** on desktop. Search by title or character.
Opening a transcript leaves the microphone off. Start typing or turn on voice to continue.

## Settings on the screen

- **Quiet / Normal / Chatty**: how often the character comments on the work (only when it matters, key moments,
  frequent updates).
- **Start muted** starts a call with the microphone off for this call. Type below the face or turn on the
  mic during the call. You can also type without voice access.
- **Waiting for the server** appears during a slow connection or reply. If a speech request takes more than
  4.5 seconds, Live tries a local English voice on your device and falls back to captions. A failed or stalled
  transcription shows a warning. You can type the missed words in the same call.
- With **Auto**, the web app prefers Gemma 4 E4B, then E2B, for conversation when the default is Qwen4 35B-A3B Computer and
  the account can use those models. This leaves room for speech on one GPU. With **Default**, background work uses the server default.
- **Behind the scenes**: shows the briefs sent to the agent, the narrator's speak/skip decisions and answers.
- **Open the agent**: the worker's own session, with its full transcript.
- **Keep working without asking**: approves the agent's ordinary steps itself; anything risky is still put to you.
  Saying "just keep going, don't ask" turns it on (`@@auto on`), "ask me first" turns it off.
- **Attitude**: sliders for humour, bluntness, seriousness, energy, warmth, talk and sarcasm. You can also say "turn
  humour up 10%", "polite filter down 20%" (bluntness up), "15% more serious" or "back to normal" (`@@tune`).
  Settings are kept per character.
- **Calls**: past calls are listed like chats; open one to read it or carry on. The web app keeps them with your chat
  history on the server (ids `live_...`). The desktop app keeps them on the computer.

## Not done yet

- The GPU talking-head avatars (Avatar studio looks) as Live mode faces: the call would speak through
  `POST /v1/avatars/turn` with `say` and draw the frames in the ASCII feel.
- Streaming speech-to-text: today a sentence is transcribed when you stop talking.

## Interruptions and half sentences

- **Speech language.** The microphone's words are transcribed in the browser's own language (`hearingLanguage`). Left to
  guess, the speech-to-text takes a cough for a word in some other language ("Merci.", "Obrigado.").
- **"Yeah" is not a turn.** When the user speaks over a character, its voice stops mid-word but nothing is thrown away
  (`LiveSpeaker.hold`: the audio clock is suspended). A cough or a listener's "yeah", "uh-huh", "okay"
  (`isBackchannel`) lets it carry on from the same word; real words cancel it. Not in meetings, and not with the
  browser's own voice, which cannot be held: there it stops as before.
- **Half a sentence waits.** Words that end on "and", "because", a comma or "..." (`looksUnfinished`) wait 1.4 s for
  the rest before they are answered.
- The server's voice is woken when the Live screen opens, so its loading time does not swallow the greeting.
