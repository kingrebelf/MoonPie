# Live mode

Live mode is a voice call with a character while an agent does the work in the background. You talk (or type); the
character answers in a few short sentences, in its own voice, with an animated ASCII-art face. As soon as it has an
idea of what you want, it starts an ordinary agent session with every tool that agent normally has, then keeps
drawing details out of you and passes them on while the work runs. Everything the agent does scrolls under the face.

- Web app: **Live** in the side nav (`/live`, scope `agents`; speech also needs `voice`).
- Desktop app: **Live** in the rail. The agent runs on this computer (files, shell, browser, computer use, MCP and
  media tools) in the folder chosen on the Sessions screen, or in a temporary folder when none is chosen.

## Two dialogues at once

| Part | What it is | Where |
|---|---|---|
| Talker | The character. One streamed chat call per thing you say, thinking off, at most about 45 spoken words. It ends its reply with `@@` lines that steer the worker. | `packages/ui/src/live/director.ts`, prompt in `personas.ts` (`talkerSystem`) |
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

## Fast replies and interrupting

- **A few words at a time.** The reply streams; the first piece is cut at the first comma or full stop after three
  words (`protocol.ts` `TalkParser`), later pieces at sentence ends. Each piece is sent to the server's voice
  (`POST /v1/audio/speech`, Kokoro, raw PCM) the moment it is complete, all in parallel, and played back to back on
  the audio clock with no gaps (`voice.ts` `LiveSpeaker`).
- **No dead air: word whiskers.** Every character has its own short sounds and phrases (`personas.ts`
  `whiskers`), spoken once when the call starts and kept ready, so they play with no wait:
  - **ack**, the moment you stop talking, while your words are still being turned into text ("Mm.", "Ooh!");
  - **think**, when the first words take more than about 1.3 s ("Hmm. Hang on.", "Let me sit with that.");
  - **hold**, every 2.8 s after that, up to three times, while a slow answer is on its way ("Still chewing on it.");
  - **back**, a quiet "mm-hm" when you pause for breath in the middle of a long sentence (at most every 5 s; not in
    Quiet mode). It does not take the floor: the character keeps listening.
  A whisker that is playing when the answer arrives is not cut off; the answer follows straight after it. Each
  character also has turns of phrase (`phrases`, like Rook's "Here's the thing,") that the talker uses now and then,
  and is told to open with a short thinking lead-in in its own voice when a question needs thought.
- **Interrupting.** Talking over the character, pressing **Stop** or Escape stops the sound within one audio
  quantum and cancels the reply being written and any comment in flight. The microphone uses echo cancellation, and
  while the character talks a louder, longer sound is needed to count as you (`SpeechGate`), so its own voice does
  not cut it off. The transcript marks a cut-off line, and the character is told where it was cut.
- The time from what you said to the first spoken word shows in the corner of the stage.

## Faces

Six characters with their own backstory, way of talking, humour, rudeness, voice and face (`personas.ts`):
**Rook** (blunt ex-demolition engineer, will roast you), **Pip** (sunny ex-kids-TV science host), **Vesper** (noir
detective), **Nana Ruth** (retired mission-control flight director), **Glitch** (chaotic gremlin in the GPU fans) and
**Sage** (quiet ex-monk founder). You can switch character mid-call; the new one picks up the same conversation and
work.

Each character's attitude defaults come from its backstory (Rook: blunt 90, sarcasm 70, warmth 25; Pip: energy 95,
warmth 95; and so on) and so does its voice: a Kokoro voice, a speed and a pitch shift in cents (Rook is am_michael
pitched down 190 cents, deep and rough; Glitch is pitched up).

Each face is a real-looking person: a sprite of 32 photos of the same person, drawn with ChatGPT image as two 4x4
sheets (`packages/ui/assets-src/live-faces/<id>.jpg` and `<id>-2.jpg`, made into `packages/ui/src/live/faces/*.webp`
by `scripts/gen-live-faces.py`, which crops them, lines up the eyes, tones them for ASCII and finds the mouth and eye
areas). Sheet 1: neutral, listening, blink, the mouth shapes "ah", "oo", "ee" and mid-word, smile, laugh, smirk,
surprised, thinking, sad, angry, excited, side-eye. Sheet 2: skeptical, disgusted, scared, embarrassed, proud,
confused, pensive, eye-roll, smug, tender, determined, exhausted, shocked, giggle, sigh, wink.

`photo.ts` (`PhotoRig`) blends them continuously, every animation frame, and `@moonpie/ui/ascii` turns the result into
ASCII art (frames are only skipped on a slow computer):

- Each sentence starts with a mood tag (`[happy]`, `[skeptical]`, `[sarcastic]` ...); the face cross-fades to that
  expression over about 220 ms instead of cutting.
- The mouth is its own layer: a soft oval patch over the mouth blends the vowel photos by the voice's loudness (an
  analyser on the output, so the lips cannot drift from the voice). The opening follows the loudness smoothly and the
  vowel changes on each syllable, so speech flows instead of stepping. Laughing and shocked faces keep their own
  open mouth.
- Eyes blink as a patch too (close 65 ms, open 110 ms) on any expression. While resting, faint passing expressions
  (a hint of a smile, a thought) come and go, with breathing, sway and small nods.

## Sounding human

What makes speech sound like a person rather than a reader, and what Live mode does about it:

- **Timing.** People answer within about 200 ms of a pause and fill a slow answer with noises. Your turn ends after
  0.85 s of quiet (shorter cuts in while you think). The character acks ("mm") when you stop after a real sentence,
  says a thinking line at 1.3 s and a holding line every few seconds; it backchannels ("mm-hm") on a breath pause only
  after 5 s of talking and at most every 12 s.
- **Noises.** A cough, a throat clear or a lone "hm" is not a turn: no ack, no reply (`isNoise`), and while the
  character talks a sound has to last 0.38 s before it cuts it off.
- **Words.** Contractions, discourse markers ("look", "right, so"), the odd restart, mirroring your words, one question
  at a time and then stop; no assistant phrases. Length follows the "talk" dial.
- **Sounds.** The talker can put `[chuckle]`, `[haha]`, `[hehe]`, `[sigh]`, `[groan]`, `[scoff]`, `[hmm]`, `[gasp]`,
  `[tsk]`, `[phew]`, `[aww]`, `[ooh]`, `[ugh]` and `[yawn]` in its speech (or `*sighs*`); each is spoken as its own
  piece with a matching face. Sarcasm has its own mood (`[sarcastic]`: smug face, slower, flatter delivery).
- **Prosody.** Every mood changes the voice's speed, pitch and loudness (excited is faster and higher, weary slower and
  lower), with a small random wobble so no two lines sound the same. Pauses between sentences and after commas vary.
- **Breath.** A soft in-breath before a longer sentence after a pause.
- **Silence.** After its last line the character stays quiet until something new happens; if it asked a question it
  waits for the answer.

The voice is still Kokoro, which has no real laughs or sighs; a voice engine with sound tags (Chatterbox Turbo) is
the next step for those.

No GPU is needed for the face. To add or redraw a character, put new sheets in the same order in
`assets-src/live-faces/` and run the script.

## Settings on the screen

- **Quiet / Normal / Chatty**: how often the character comments on the work (only when it matters, key moments,
  frequent updates).
- **Mic on/off**: without a microphone (or without the `voice` scope) you type, and the character uses the browser's
  own voice when the server cannot speak.
- **Behind the scenes**: shows the briefs sent to the agent, the narrator's speak/skip decisions and answers.
- **Open the agent**: the worker's own session, with its full transcript.
- **Keep working without asking**: approves the agent's ordinary steps itself; anything risky is still put to you.
  Saying "just keep going, don't ask" turns it on (`@@auto on`), "ask me first" turns it off.
- **Attitude**: sliders for humour, bluntness, seriousness, energy, warmth, talk and sarcasm. You can also say "turn
  humour up 10%", "polite filter down 20%" (bluntness up), "15% more serious" or "back to normal" (`@@tune`).
  Settings are kept per character.
- **Calls**: past calls are listed like chats; open one to read it or carry on. The web app keeps them with your chat
  history on the server (ids `live_...`, left out of the chat list); the desktop app keeps them on the computer.

## Not done yet

- The GPU talking-head avatars (Avatar studio looks) as Live mode faces: the call would speak through
  `POST /v1/avatars/turn` with `say` and draw the frames in the ASCII feel.
- Streaming speech-to-text: today a sentence is transcribed when you stop talking.
