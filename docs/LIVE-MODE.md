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
- **A sound at once.** If the first words take more than about 0.4 s, the character makes a short filler sound
  ("Mm.", "Ooh!") that was spoken once when the call started and is kept ready.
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

The face is drawn, not downloaded: `face.ts` paints a shaded face on a hidden canvas from a handful of numbers (brows,
lids, gaze, smile, smirk, jaw, head pose), and `@moonpie/ui/ascii` turns it into ASCII art about 30 times a second.
Each sentence of the talker starts with a mood tag (`[happy]`, `[smirk]`, `[worried]` ...) that changes the face when
that sentence starts playing; the springs reach half way in about 80 ms. The jaw follows the loudness of the sound
that is actually playing (an analyser on the output), so the lips cannot drift from the voice. Blinks, small eye
movements, breathing and talking head motion keep it alive. No GPU is needed for the face.

## Settings on the screen

- **Quiet / Normal / Chatty**: how often the character comments on the work (only when it matters, key moments,
  frequent updates).
- **Mic on/off**: without a microphone (or without the `voice` scope) you type, and the character uses the browser's
  own voice when the server cannot speak.
- **Behind the scenes**: shows the briefs sent to the agent, the narrator's speak/skip decisions and answers.
- **Open the agent**: the worker's own session, with its full transcript.

## Not done yet

- The GPU talking-head avatars (Avatar studio looks) as Live mode faces: the call would speak through
  `POST /v1/avatars/turn` with `say` and draw the frames in the ASCII feel.
- Streaming speech-to-text: today a sentence is transcribed when you stop talking.
