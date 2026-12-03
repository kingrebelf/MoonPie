# Cast: one character, every studio

Create a character once (a look, a voice, a short bio) and use it wherever you make things, so it looks and sounds
the same everywhere. Cast is a workflow: **Workflows > Cast** (`/workflows/cast`). Its card has a short video that
shows it.

## In the app

1. **Describe someone.** Press **New character** and write a sentence: "Captain Biscuit, a grumpy tin robot who runs
   a bakery on the moon." Optionally name a picture style. Press **Draft the sheet**.
2. **Adjust the draft.** The language model writes a name, a bio, a few traits, the look in words, a picture style, a
   line the character would say, and picks a voice and its usual mood. Change anything. (An account without the `llm`
   scope, or a server whose model does not answer, gets a plain draft made from the sentence, and says so.)
3. **Create and draw the sheet.** Four pictures are drawn: the **portrait** first, then **side**, **back** and
   **full body**, each with the portrait as its reference so they show the same character. They are ordinary images
   of your library ("Captain Biscuit · portrait"). **New look** under a picture draws that one again; the old picture
   stays until the new one is ready.
4. **Audition the voice.** Pick a voice of the voice library (built-in, a blend, or one of your cloned voices), its
   usual mood (an emotion preset of the Voice studio) and pace, then press **Audition**: the character says its line.
5. **Use the character.** The sheet's **Appears in** column opens each studio with the character loaded, and every
   studio has a **Cast** button that does the same from there:

| Where | What the Cast button fills in |
|---|---|
| Image studio | The character's pictures as **reference images** (up to four, portrait first). Write the scene; the model keeps the look. |
| Video studio | The portrait and the full-body view as **subject references** of the clip. The start frame stays free. |
| Voice studio | The character's **voice**, with its usual mood and pace on the engine that voice speaks with. |
| Avatar | The portrait is added as a **look** of the live avatar, to talk to face to face. |
| Showrunner | Cast members of a film (their pictures steer every shot they are in) and its narrator. See [SHOWRUNNER.md](SHOWRUNNER.md). |

Cast never adds a model or a worker: the picker only fills in fields the studios already have. Creating a character
is a few seconds of normal image jobs; using one costs nothing extra.

### Yours, shared, and real people

- A character is **private to you** (your account: signed in, and through your keys). Admins see everyone's.
- **Share with everyone on this server** lets others use it and **Duplicate** it; only you can change or delete it.
  Someone using a shared character gets its pictures through Cast (not your image library), and its voice only when
  it is one they may speak with (a built-in voice, or a voice of their own); otherwise they pick another.
- A character that is **a real person**, or that speaks with a **cloned voice**, needs the same tick a voice clone
  needs: "I have the right to use this person's likeness and voice." Without it the character is not saved.
- Looks stay consistent as far as reference pictures allow: good for stylised characters, weaker for photoreal faces.

## API

Scope `images` (an audition also needs `voice`; a written draft needs `llm`). On the main API and the public API
listener. Types: `packages/shared/src/cast.ts`. Server: `apps/server/src/cast/`.

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/cast` | `{object: "list", data: [character], limit}`: your characters and the shared ones, newest first |
| POST | `/v1/cast/draft` | `{"description", "style"?}`: a sheet drafted from one sentence, nothing saved: `name`, `bio`, `traits`, `look`, `style`, `line`, `voice`, `source` (`model` or `plain`), `note` |
| POST | `/v1/cast` | Create: `name` (required), `description`, `bio`, `traits[]`, `look`, `style`, `line`, `voice` (`{voice, engine?, preset?, speed?}` or null), `real_person`, `consent`, `shared`, `draw` (`"sheet"`: the portrait, then the other views; `"portrait"`; default false). 201 |
| GET | `/v1/cast/{id}` | One character |
| PATCH | `/v1/cast/{id}` | Change any of the create fields; `pictures: {"<slot>": "<image job id>" \| null}` uses a finished image of your library for a slot |
| DELETE | `/v1/cast/{id}` | Delete it (its pictures stay in the image library) |
| POST | `/v1/cast/{id}/duplicate` | A copy you own (of your own character, or of one shared with you). 201 |
| POST | `/v1/cast/{id}/pictures` | Draw pictures: `{"slots": ["portrait", "side", "back", "full"]}` (default: the missing ones). 202 with `character` and the image `jobs` |
| GET | `/v1/cast/{id}/pictures/{slot}` | The picture (PNG), for anyone who may use the character |
| POST | `/v1/cast/{id}/audition` | `{"text"?}`: the character says its line (or the text). 202 with a speech job; fetch its `result_url` when it is done |

A character:

```json
{
  "id": "cast_x3k9a7m2q0zb", "object": "cast.character", "name": "Captain Biscuit",
  "description": "a grumpy tin robot who runs a bakery on the moon",
  "bio": "Complains about everything, secretly gives away the best pies.", "traits": ["dry humour", "short sentences"],
  "look": "a dented tin robot with round brass eyes and a tall baker's hat", "style": "gouache storybook illustration",
  "line": "Crumbs. Every one of you.",
  "voice": { "voice": "bm_george", "preset": "serious", "speed": 0.95, "name": null, "type": "builtin", "usable": true, "reason": null },
  "pictures": [
    { "slot": "portrait", "job_id": "img_...", "state": "ready", "url": "/v1/cast/cast_x3k9a7m2q0zb/pictures/portrait?v=...", "error": null },
    { "slot": "side", "job_id": null, "state": "drawing", "url": null, "error": null }
  ],
  "real_person": false, "consent": null, "shared": false, "owner": "you", "created_at": 1796240000, "updated_at": 1796240000
}
```

- `pictures[].state`: `ready`, `drawing` (a new picture is being made; the old `url` stays until it is done),
  `failed` (with `error`) or `empty` (none drawn yet; `url` is null). `job_id` is null for a character shared with you: fetch the picture by its `url`.
- `voice.usable` is false, with a `reason`, when the caller cannot speak with the voice.
- `owner`: `you`, `shared` (somebody else's, shared with everyone) or `other` (an admin looking at somebody else's).

Errors: 404 for a character that is not yours or shared; 403 when changing a shared one; 409 at the account's limit,
for a view before the portrait exists, and for an audition without a usable voice; 422 with `param` for a bad field
(`consent` when the right-to-use tick is missing); 403 `scope_denied` for an audition without the `voice` scope.

```sh
curl -s $MOONPIE_URL/v1/cast -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"name": "Captain Biscuit", "look": "a dented tin robot with a tall baker'"'"'s hat", "style": "gouache storybook",
       "voice": {"voice": "bm_george", "preset": "serious"}, "draw": "sheet"}'                       # 201, drawing
curl -s $MOONPIE_URL/v1/cast/cast_x3k9a7m2q0zb -H "Authorization: Bearer $MOONPIE_API_KEY"         # poll until ready
# Put the character in a picture: its portrait job as a reference image.
curl -s $MOONPIE_URL/v1/images/generations -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"prompt": "the robot serving pies at a market stall", "reference_image_ids": ["img_..."]}'
```

## Settings

`generators.cast.max_per_owner` (100): characters one key or user may keep. `generators.cast.llm_model` (unset):
the model that drafts sheets. See [CONFIGURATION.md](CONFIGURATION.md#generators).

## How it is built

- One table, `cast_characters` (created by the module): the name, the owner, the shared flag, and a JSON record that
  points at picture jobs and holds the voice choice. Nothing is copied: delete a picture from the library and the
  slot is empty again.
- Pictures are `POST /v1/images/generations` jobs tagged `meta.cast = {character, slot}`. When one finishes the
  character takes it; when the portrait of a sheet finishes, the other three views are queued with it as reference.
  A restart picks up pictures that finished meanwhile.
- The Cast picker (`apps/web/src/pages/workflows/cast/CastPicker.tsx`) is the only thing the studios know about Cast.

## Not in this version

The proposal also sketched a character as a chat persona (picked instead of a model), a Telegram identity, a "Twin"
preset built from your own voice profile and chats, a persona LoRA, a 3D model per character, and agent tools
(`list_cast`). None of those are built yet; the record has room for them.
