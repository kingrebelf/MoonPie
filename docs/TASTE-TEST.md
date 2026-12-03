# Taste Test

Taste Test runs blind tastings between your models. You ask one question; two to four models answer it; the answers
arrive as **A**, **B**, **C** with the names hidden. You pick the one you like, the names turn over, and your own
rating of each model moves for that kind of task. Over time you get a leaderboard built from your votes alone.

It lives in **Workflows → Taste Test** (`/workflows/taste-test`). In Chat, the **Taste test** chip under the message box
carries what you typed over to it.

This is your taste, not a benchmark. The board shows how many rounds stand behind every number and how unsure it
still is.

## What can be tasted

| Kind | Contestants | What they get | Scope needed |
|---|---|---|---|
| Chat models | Every chat model your account may use | Your prompt as one user message, thinking off, the same answer cap for all | `llm` |
| Voices | Voice engines with voices of their own: Kokoro, Chatterbox, Chatterbox Multilingual, CosyVoice 3 | The line to speak, each engine's default voice | `voice` |
| Sound effects | MOSS-SoundEffect and Stable Audio 3 | The sound to make, 5 seconds | `sound` |
| Music | ACE-Step and LeVo 2 | The style, 30 seconds, instrumental | `sound` |

Only what is installed on the server is offered. There is one image model, so pictures are not tasted here; use
[compare grids](COMPARE-GRIDS.md) for seeds, prompts and steps. IndexTTS-2 has no voices of its own (it only clones),
so it does not take part.

## A round, step by step

1. Choose what to taste and write the prompt.
2. Choose two to four contestants, or none: Moon-Pie then picks, preferring models that are in memory (they answer at
   once) and models you have voted on least. A green dot marks a loaded contestant.
3. **Start the tasting.** The cards fill in as answers arrive. A model that is not in memory has to load first.
4. As soon as two answers are in you may vote: **Pick A** (or B, C...), or **They are as good as each other**. An
   answer that has not arrived when you vote is out of the round.
5. The cards turn over: who wrote what, how the rating changed, and for chat models the speed. For audio, **Keep in
   Library** puts that clip in your Library as an ordinary result.

Before the vote nothing names a contestant: not the round, not the list of waiting rounds, not the audio, and not the
error of a contestant that failed.

The round is sorted into a task by the words of the prompt (Coding, Stories, Explaining, Reasoning, Writing help,
Everyday chat). If the guess is wrong, change **Counts for** before you vote.

## Ratings

Every contestant starts at 1000 on every task. A vote is scored the Elo way: the picked answer beats each of the
others; the others do not play each other, because nobody said which of them was better. Beating a model you usually
prefer moves the ratings a lot; the expected result moves them little. A tie is a draw between every pair. In a round
of three or four, each pairing counts for less, so one vote moves the winner about as far as in a round of two.

Beside each rating is its margin (`± 100`). It is about `400 / √rounds`: after 4 rounds a rating is good to roughly
± 200 points, after 16 to ± 100, after 100 to ± 40. Rows with fewer than five rounds are greyed and say "too few to
say".

Ratings, rounds and boards are per account. Nobody else sees yours and yours do not affect anybody else's.

## Re-tasting a new model

When a model, a new quantisation or a LoRA is added, **Re-taste a model** replays the prompts you already voted on
(the newest, one per task first) for that model against your current favourites on each task. A LoRA is always tasted
against its base as well. The rounds run in the `batch` class, one contestant at a time, and then wait under
**Waiting for your vote** with their names hidden.

With `generators.taste_test.retaste.auto` on, this happens by itself each night for chat models your account has not
tasted yet. The first night an account is seen its models are only noted, so a whole library is never replayed at
once.

### Models that evict everything

A model that needs every GPU would unload the other contestants when it loads, and they would unload it in turn. List
such models in `generators.taste_test.night_only_models`: they cannot join a live round, they join re-tastings, and
there they answer last.

## Costs and limits

A round is as many generations as it has contestants; they are queued and counted like your other requests (token
quota, daily job quota, priority class). Limits are settings under `generators.taste_test`
([CONFIGURATION.md](CONFIGURATION.md#generators)): contestants per round (3), answer length (400 tokens),
time per contestant (300 s), rounds being answered at once per account (3), rounds kept per account (300).

Audio made for a tasting is hidden from the Library and kept with its round. Deleting the round deletes it, unless
you kept it. A tasting cannot be made in incognito, because its vote is stored.

## API

All routes need one of the `llm`, `voice` or `sound` scopes, and the scope of the kind being tasted.

| Route | What |
|---|---|
| `GET /v1/taste/contestants?kind=chat\|speech\|sound\|music` | Who can take part: `id`, `label`, `loaded`, `night_only`, `base` |
| `POST /v1/taste/rounds` | Start a round: `prompt`, optional `kind` (default `chat`), `contestants` (2 to 4 ids), `task`. Answers `202` with the round |
| `GET /v1/taste/rounds/{id}` | The round. Poll it while `state` is `running` |
| `GET /v1/taste/rounds?state=waiting\|voted&limit=` | Your rounds, newest first, and how many wait for a vote |
| `POST /v1/taste/rounds/{id}/vote` | `pick`: a label (`A`...) or `tie`; optional `task` to move the round to another board |
| `POST /v1/taste/rounds/{id}/keep` | After the vote: `label` of an audio answer to keep in the Library |
| `GET /v1/taste/rounds/{id}/media/{label}` | The audio of an answer |
| `DELETE /v1/taste/rounds/{id}` | Delete a round (ratings stay) |
| `GET /v1/taste/leaderboard` | Your boards: per task, rows with `rating`, `rounds`, `wins`, `ties`, `losses`, `margin`, `confidence` |
| `POST /v1/taste/retaste` | `model`: replay your saved prompts for it. Answers `202` with the rounds made |

A round object:

```json
{
  "id": "tst_Qk3…", "object": "taste.round", "kind": "chat", "task": "stories", "state": "ready",
  "prompt": "Open a ghost story in three sentences", "origin": "you", "pick": null,
  "answers": [
    { "label": "A", "state": "done", "text": "The lighthouse had been dark…", "media": null,
      "contestant": null, "contestant_label": null, "tokens_per_s": null, "seconds": null, "delta": null, "rating": null }
  ]
}
```

`state` is `running` (answers on the way), `ready` (two or more to compare), `voted` or `failed` (fewer than two
answered). `contestant`, `contestant_label`, `tokens_per_s`, `seconds`, `delta` and `rating` are `null` until the
round is voted on.

## How it is built

`apps/server/src/generators/taste.ts` holds the service and routes; the rating maths and the task sorting are in
`packages/shared/src/taste.ts` and are shared with the web UI. Chat contestants are asked through the LLM gateway as
the caller, so every answer is queued and recorded like a chat request. Voice, sound and song contestants are
ordinary jobs of the caller with `meta.hidden`. Three tables hold the state: `taste_rounds`, `taste_ratings` and
`taste_seen`; the service creates them when it starts.
