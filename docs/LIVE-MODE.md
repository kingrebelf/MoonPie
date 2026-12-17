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
  - **ack**, the moment you stop talking, while your words are still being turned into text ("Mm.", "Hm."). One at
    most, and never a word that agrees ("Yes!", "Right."): it is said before your words are known;
  - **think**, when the first words take more than about 1.8 s ("Hmm. Hang on.", "Let me sit with that.");
  - **hold**, at 5 s and once more at 10 s while a slow answer is on its way ("Still chewing on it."), then quiet.
    Two whiskers are never closer than 1.2 s, and the answer follows a whisker with no pause or breath in between;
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

Six characters with their own way of talking, humour, rudeness, voice and face (`personas.ts`): **Rook** (blunt, dry,
will roast you), **Pip** (sunny and quick), **Vesper** (low, measured, sharp), **Nana Ruth** (calm and warm),
**Glitch** (chaotic, fast, sarcastic) and **Sage** (quiet, few words). You can switch character mid-call; the new one
picks up the same conversation and work.

A character is a tone, not a biography. They used to have backstories (an ex-demolition engineer, a noir detective
...) and the model kept talking about them and inventing more; now nothing in the prompt describes a past, and the
talker is told never to invent facts or stories about itself and to stay on what the user raised.

Each character has its own attitude defaults (Rook: blunt 90, sarcasm 70, warmth 25; Pip: energy 95,
warmth 95; and so on) and so does its voice: a Kokoro voice, a speed and a pitch shift in cents (Rook is am_michael
pitched down 190 cents, deep and rough; Glitch is pitched up).

Each face is a real-looking person: a sprite of 32 photos of the same person, drawn with ChatGPT image as two 4x4
sheets (`packages/ui/assets-src/live-faces/<id>.jpg` and `<id>-2.jpg`, made into `packages/ui/src/live/faces/*.webp`
by `scripts/gen-live-faces.py`, which crops them, brings every head to the same size and place (the sheets draw it up
to 10 % larger or smaller from cell to cell), tones them for ASCII and finds the mouth and eye areas). Sheet 1: neutral, listening, blink, the mouth shapes "ah", "oo", "ee" and mid-word, smile, laugh, smirk,
surprised, thinking, sad, angry, excited, side-eye. Sheet 2: skeptical, disgusted, scared, embarrassed, proud,
confused, pensive, eye-roll, smug, tender, determined, exhausted, shocked, giggle, sigh, wink.

`photo.ts` (`PhotoRig`) decides every animation frame which photos show and how strongly, `morph.ts` (`FaceMorph`)
draws the in-between, and `@moonpie/ui/ascii` turns the result into ASCII art:

- **A morphing flipbook, not a cross-fade.** Fading one photo into another shows both at once half-way: two mouths,
  two sets of eyelids. Instead every photo comes with a flow (`faces/<id>.flow.png`, about 95 KB a character, made by
  `gen-live-faces.py` with dense optical flow, OpenCV): where each point of the neutral photo is in that photo. An
  in-between moves every point part of the way along its flows and only then mixes the photos, so they are lined up
  where they mix: one face changing shape. Any share gives a frame, so there is a true in-between for every screen
  frame at any frame rate. The whole face is between two photos at most; a new expression waits for the change under
  way (hurried) rather than adding a third.
- A change of expression takes about 0.4 s, eased, and the eyes and brows start a little before the mouth.
- **One head pose.** The sheets tilt the head differently from photo to photo; `gen-live-faces.py` turns, sizes and
  moves every photo so the head sits as in the neutral one (`upright`). A tilt morphed point by point looks like a
  face being squeezed; the head's own tilts and nods are done by the rig, on the whole picture.
- **Far-apart expressions go by way of a plain face.** Between a smile and a scowl (`farApart`) the picture passes
  through the neutral photo, so the middle of the change is never one expression's brows over the other's mouth. The
  eyes jump from one look to the next (a saccade) under the blink instead of gliding.
- The mouth is not pasted on: inside a soft area round the lips the mood's own mouth is morphed toward a mouth-shape
  photo, by how open the jaw is. Between sounds it is the mood's own mouth again.
- A blink is the blink photo's eyelid sliding down over each eye (lashes leading, the lid skin unfolding from the
  brow), about 100 ms down, 50 ms shut and 230 ms up.
- The reply starts with a mood tag (`[happy]`, `[skeptical]`, `[sarcastic]` ...) and carries another only where the
  feeling changes; the face morphs to that expression, with a blink over the change. An
  expression is held at least 0.7 s (no flicker of faces), "thinking" only shows when the wait lasts, and sudden
  feelings (a laugh, a shock) show at once.
- The mouth shape is chosen from the sound itself (the output's spectrum: bright sounds spread the lips, dark ones
  round them), one at a time. Laughing and shocked faces keep their own open mouth.
- Blinks come at uneven intervals, sometimes twice in a row, and often as a stretch of talk starts or ends. While
  resting, a faint near-neighbour expression passes now and then.
- The head breathes and sways slowly, leans in a little while you talk, nods on "mm" and "mm-hm", and lifts slightly
  over a phrase. It never moves with the syllables: in ASCII that made every character of the face flicker.
- Steady characters: a cell keeps its character unless another fits clearly better (`steady` in `AsciiFrame`), and a
  character that does change dissolves into the next over about 40 ms (`dissolve` in `AsciiPainter`). Together with
  the steadier head this cut frame-to-frame flicker to about a third while talking.

## Sounding human

The numbers below come from the conversation research (Levinson & Torreira 2015 on turn gaps; Schegloff 2000 and
Gervits & Scheutz 2018 on overlap; Ward on backchannels; Kwon 2013, Sforza 2008 and Hömke 2017/2018 on blinks;
Schmidt 2009 on smile onsets) and from what production voice agents ship (LiveKit, Pipecat, Vapi, OpenAI Realtime).

- **Talking over it.** People say "yeah", "uh-huh", "okay" while listening without wanting the floor. When you make
  a sound over the character its voice turns down; after 0.5 s of sound it stops mid-word but keeps everything it was
  going to say. If what you said turns out to be a backchannel or a cough (`isBackchannel`), it carries on from
  exactly where it stopped. Only real words cancel it.
- **Unfinished sentences.** A sentence that ends on "and", "so", "the", a comma ... is not answered yet
  (`looksUnfinished`): the character waits up to 1.4 s for the rest and answers both parts together.
- **No sound when you stop.** People answer within a few hundred ms and so does the character (about 0.5 s on Max),
  so the old automatic "Mm." is gone: the face nods. A filler comes only when the answer is slow: "Mm." at 1.2 s,
  a thinking line at 2.6 s, "still on it" at 6 s and 12 s.
- **Hearing.** Speech-to-text is told the browser's language. Left to guess, it turned coughs and half words into
  "Merci." or "Obrigado." and the character answered them. The talker is also told not to build an answer on a
  fragment but to ask again.
- **Memory.** What is remembered about the user is background only: the character never brings it up or steers
  toward it unless the user raises it.
- **Blinks.** About 380 ms: 100 ms closing (accelerating), 50 ms shut, 230 ms reopening (fast, then a slow tail). A
  third of blinks close only part of the way, as real ones do.
- **Expressions.** A change takes about 0.55 s, eased, eyes and brows leading the mouth, and is held at least 1 s.
- **Voice warm-up.** The server's voice is woken while you pick a character, so the greeting is not lost to loading.

What makes speech sound like a person rather than a reader, and what Live mode does about it:

- **Timing.** People answer within about 200 ms of a pause and fill a slow answer with noises. Your turn ends after
  0.75 s of quiet, or 0.55 s after a short answer of a word or two. If you were only pausing and carry on, nothing is
  lost: words that come back as text while you are talking again wait and are answered together with the rest. The
  character acks ("mm") when you stop after a real sentence, says a thinking line at 1.8 s and a holding line at 5 s
  and 10 s; it backchannels ("mm-hm") on a breath pause only
  after 5 s of talking and at most every 12 s.
- **Noises.** A cough, a throat clear or a lone "hm" is not a turn: no ack, no reply (`isNoise`). A sound that
  starts only turns the voice down (`stir`); it stops the character and cancels its reply only once it has lasted
  0.4 s (`bargeIn`), so a cough no longer loses the answer or the "it's finished" announcement. Stopping fades the
  voice over 30 ms instead of clicking.
- **One question.** The prompt asks for at most one question, last; the director also enforces it: once a real
  question has been spoken, the rest of that reply is not said (directives still run).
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
