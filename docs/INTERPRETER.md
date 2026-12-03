# Interpreter

Speak your language; your avatar says it in theirs, with your face and, if you want, your own voice. Interpreter is
a mode of the live avatar page.

Where: **Avatar** (or Studio, Avatar), the switch **Conversation | Interpreter** under the picture;
`/avatar?mode=interpreter` opens in it. **Workflows, Interpreter** explains it. API:
[API.md, Interpreter](API.md#interpreter).

## Using it

1. Choose **Interpreter**, then the pair: "I speak English", "They speak Spanish". The round button swaps them.
2. Press **Switch on and interpret**. The avatar borrows a GPU and loads its voice and face (about a minute).
3. Say a whole sentence, then pause. The picture shows "translating…"; a few seconds later your avatar says it in
   Spanish, lips moving. You can also type a sentence.
4. Captions show both languages, on the picture and in the list under it, so names and numbers can be checked.

**Voice.** *Built-in (fast)* uses a voice of the other language. *My voice (slower)* uses your cloned voice: record
or pick a voice sample under Voice (engine "Expressive") first. Only clone a voice you have permission to use.

**Conversation.** Switch on "Conversation: the other person answers on this microphone". You then read their
words in your language and hear them in a built-in voice (your face does not say them; "captions only" is a
switch).

- Hands-free: the listening model detects the language of each sentence. Their language means them; anything else
  means you.
- Hold to talk (Conversation settings, "Hold to talk"): two buttons, "I talk" and "They talk".

**Speak sentence by sentence.** On (the default), each sentence is spoken as soon as it is translated. Off, the
avatar waits for the whole translation.

## Where the seconds go

The card beside the picture shows each stage of your last sentence. Before the first one it shows estimates:

| Stage | My voice | Built-in voice | |
|---|---|---|---|
| Listen (faster-whisper) | 0.6 s | 0.6 s | estimate |
| Translate (the language model) | 0.9 s | 0.9 s | estimate |
| Speak | 3.0 s | 0.2 s | measured before: Chatterbox about 3 s a sentence, Kokoro 0.19 s for two |
| Lips (MuseTalk, first frame) | 0.16 s | 0.16 s | measured before |
| To the first moving lips | about 4.7 s | about 1.9 s | |

With your own voice this is consecutive interpreting with a pause of four to six seconds. The first sentence of a
cloned voice in a new language also waits about half a minute while Chatterbox Multilingual loads; the page says so.

## Languages

`GET /v1/avatars/interpret` lists them. Everything runs on the avatar's own GPU unit, so the lists are those of the
engines its voice process has:

- **Fast built-in voices** (Kokoro): English, Spanish, French, Hindi, Italian, Portuguese.
- **Other built-in voices and every cloned voice** (Chatterbox Multilingual): 23 languages, among them German,
  Dutch, Polish, Russian, Turkish, Arabic, Hebrew, Chinese, Japanese and Korean. English clones use Chatterbox.

CosyVoice 3 also clones across languages, but it is a worker of its own on another GPU and is not used live.

## What it uses, and what it keeps

- The avatar's GPU (about 14 GB: face and voice) and the language model. No other card.
- The translation prompt is Translate's ([TRANSLATE](TRANSLATE.md)), tuned to keep spoken length, with one line
  added: translate what was said, never answer it.
- Nothing of an interpreted call is remembered: no conversation memory and no saved audio beyond the last 90
  seconds the avatar keeps for "voice from this call".

## Limits

- Speech recognition is weakest on names and numbers: check the captions.
- To use it inside a real video call, share the browser tab in the call. A virtual camera and microphone need the
  desktop app and are not built.
- Avatar models (MuseTalk, LivePortrait with InsightFace) have non-commercial licences.

## Video voicemail

For a message rather than a conversation: make a talking video once in the Avatar studio and press **Translate**
on it ([AVATAR-STUDIO](AVATAR-STUDIO.md)). The same face and voice, in each language you pick. The Interpreter
links there; it has no recorder of its own.
