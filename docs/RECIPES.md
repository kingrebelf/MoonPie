# Recipes

A recipe chains the studios into one click: write, paint, cut out, 3D, speak, film, sound, music, pack. It has one
or two blanks ("a tin robot gardener"); you fill them in and press **Bake**. The same recipe also runs from a
schedule, an incoming webhook, a chat command and an agent tool, and it is a small JSON file you can send to someone
else who runs Moon-Pie.

Web UI: **Workflows → Recipes**. Routes: [API.md](API.md#recipes). Shapes: `packages/shared/src/recipes.ts`.
Server module: `apps/server/src/recipes/`.

## Using it

1. **From a result.** Open any finished result in the Studio, choose **How this was made**. You see the chain of
   jobs behind it (prompt, studio, model, settings, and the result each step fed), oldest first. **Save as recipe**
   turns that chain into a recipe: the first prompt becomes the blank, each step takes the result of the one before.
   What cannot be carried over (an uploaded picture, a kind recipes cannot run) is listed; when the chain started from
   an upload, the recipe paints a picture from the blank instead.
2. **From scratch.** **New recipe** opens the editor: a name, the blank and its example, and the steps in order. Each
   step has its main text (a prompt, a line to speak), where it takes its picture from, how many variations, and
   "Stop and let me pick one". "All settings (JSON)" shows the step's whole request: the same fields the studio's own
   create request takes (size, seed, engine, voice, seconds).
3. **Bake.** Fill the blank and press Bake. One card shows the chain filling in from left to right. Every step is an
   ordinary job: **Open job** shows it in the Studio, **Redo this step** runs it (and the steps that use it) again,
   and clicking another variation swaps the pick and re-runs only the steps after it.
4. **Tonight instead.** The moon button beside Bake puts the run on the [Moonlight Shift](MOONLIGHT.md) wish list.

Two examples are built in ("Desk toy from one line", "Poster and jingle"). They cannot be changed: **Save a copy to
edit**.

## The recipe file

```json
{
  "format": "moonpie-recipe",
  "version": 1,
  "name": "Desk toy from one line",
  "description": "One line becomes a painted character, a cut-out, a 3D model and a spoken greeting.",
  "blanks": [{ "name": "input", "label": "The toy", "example": "a tin robot gardener with a tiny watering can" }],
  "steps": [
    { "id": "write", "kind": "llm", "title": "Write",
      "settings": { "instruction": "A small desk toy: {{input}}. Write a picture prompt and a greeting.",
                    "fields": { "prompt": "The picture prompt, one sentence", "greeting": "A greeting of at most 20 words" } } },
    { "id": "paint", "kind": "image", "settings": { "prompt": "{{steps.write.prompt}}", "variations": 4 }, "pick": true },
    { "id": "cutout", "kind": "cutout", "settings": { "image": "{{steps.paint.result}}" } },
    { "id": "model", "kind": "3d", "settings": { "image": "{{steps.cutout.result}}" } },
    { "id": "speak", "kind": "speech", "settings": { "input": "{{steps.write.greeting}}", "voice": "af_heart" } },
    { "id": "pack", "kind": "assemble", "settings": { "collection": "{{input}}" } }
  ]
}
```

| Kind | What it does | Its settings |
| --- | --- | --- |
| `llm` (Write) | The language model writes named pieces of text, through the gateway with a JSON schema | `instruction`, `fields: { name: "what to write" }`, optional `model`, `temperature` |
| `image` (Paint) | A picture | As `POST /v1/images/generations`; `references: ["{{steps.x.result}}"]` uses earlier pictures as references. No `seed`: a new picture every run |
| `cutout` (Cut out) | Background removal | `image`: the result of an earlier picture step |
| `3d` (3D) | A 3D model of a picture | `image` (an earlier picture or cut-out), then as `POST /v1/assets` (`engine`, `resolution`, `params`) |
| `sound`, `music`, `video` | A sound effect, a song, a clip | As `POST /v1/sounds`, `/v1/music`, `/v1/videos`; a video's `image` may be an earlier picture (its first frame) |
| `speech` (Speak) | A voice reads a line | As `POST /v1/audio/speech` (`input`, `voice`, `speed`, `engine`) |
| `assemble` (Pack) | Every result of the run in one Library collection | `collection`: its name (default: the recipe's name) |

Placeholders: `{{input}}` is the first blank, `{{inputs.<name>}}` any blank, `{{steps.<id>.<field>}}` a field a Write
step wrote, and a setting that is exactly `{{steps.<id>.result}}` is the result of that step, handed over as a file.
A recipe that names a step that does not come before it, a blank it does not have, or the "result" of a Write step
is refused when it is saved, with the reason in words.

Limits: 12 steps, 4 blanks (one or two is the idea), 64 KB per recipe, 100 recipes per account, 4 runs going at once
per account, the last 50 runs per recipe are remembered (their results stay in the Library either way).

**Export** downloads the document above as `<name>.recipe.json`; **Import** takes such a file and makes a private
copy. Nothing in it names a server, an account or a file, so it works on any Moon-Pie that has the models its steps
use.

## How a run works

- Each step's jobs are created in process as the person who started the run: the same scope checks, daily quota,
  queue limits and accounting as the create routes. A recipe never gives anyone more than they could do by hand, and
  a run is refused at the start when the credential lacks the scope of one of its steps.
- A step starts as soon as the steps it names are done, so steps that do not depend on each other run side by side on
  different GPUs (in the example, Speak only needs Write and runs while the 3D step works).
- While a step runs, the model of the step after it is warmed: the runner takes a `batch` queue ticket for that
  model and gives the slot back the moment it is bound. The pool loads the model on an idle card meanwhile, so there
  is no cold start between steps. The waiting tile says "its model is warming up".
- A queue that is full (`generators.max_active`) is waited for: the step says why and tries again every few seconds.
  A daily quota that is used up fails the step with the server's own sentence.
- A failed step stops only the steps behind it. **Pick up where it stopped** runs the failed step again without
  redoing the ones before it. A run keeps its own copy of the recipe: editing the recipe never changes a run.
- Runs survive a restart: jobs are picked up by the job system, and a step that was being started is started again.
- Jobs carry `meta.recipe` (`run`, `step`, `name`) and the usual `parent_id`, so the Library shows the family.

## Other ways to run one

| From | How | Queue class |
| --- | --- | --- |
| The page, the API | Bake, or `POST /v1/recipes/{id}/runs` with `{ "inputs": { "input": "…" } }` | The caller's own (`priority` or `X-MoonPie-Priority` to lower it) |
| A schedule | "Schedule" on the recipe, or a schedule whose task has `"recipe": { "id": "…", "inputs": { … } }` ([SCHEDULES.md](SCHEDULES.md)). No agent session is used | The schedule's (`batch` by default) |
| An incoming webhook | "Webhook" on the recipe, or a webhook whose action is `{ "type": "recipe", "recipe_id": "…", "inputs": { "input": "{{body.title}}" } }` ([WEBHOOKS.md](WEBHOOKS.md)); the run id comes back in `job_ids` | `batch` |
| A chat | `/bake` lists your recipes; `/bake desk-toy a tin robot gardener` runs one and posts what it made ([CHANNELS.md](CHANNELS.md)) | The linked account's own |
| An agent | The `run_recipe` tool (and `list_recipes`): "bake the desk toy recipe for a brass owl" ([AGENTS.md](AGENTS.md)). Off by default for webhook-started agents | The session's |

Runs nobody is watching (schedule, webhook, chat, agent, Moonlight Shift) do not stop at "pick one": they take the
first variation.

## Whose recipes

A recipe belongs to the account that saved it. An owner or an `admin` key can **share** one with everyone on the
server: others can then see, run, export and copy it, but only its owner and admins can change or delete it. Runs
are always private to whoever started them.

## Not built

- No node graph: a recipe is a list of whole jobs with simple fan-out, on purpose (ComfyUI exists for graphs).
- A Pack step makes a Library collection; the zip is the Library's own download of that collection's results
  ("Download zip" on a finished run), not a file stored with the run.
- Avatar clips and training runs cannot be steps.
