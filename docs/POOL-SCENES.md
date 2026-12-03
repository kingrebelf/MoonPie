# Pool scenes

A **scene** is a named preset for the GPU pool: which models stay loaded, and which GPUs they prefer. Think "Music
session" (music and sound effects warm, everything else out of the way) or "Agent day" (two language models ready for
agents during work hours). You switch between them with one click in **Settings > GPU pool > Scenes**, from the
desktop app's Server screen, or let a scene apply itself on a weekly timetable.

Scenes are for the owner only (the `admin` scope). Every change and every apply is in the audit log (`pool.scene.*`).

## What a scene holds

| Field | What it means |
|---|---|
| Name, description, icon | How it looks in the app. The icon is one of `layers`, `music`, `bot`, `image`, `video`, `mic`, `box`, `moon`, `sun`, `sparkles`, `gamepad`, `briefcase`, `brain`, `zap`. |
| Keep loaded (`keep_loaded`) | Models to load now and keep loaded (the same as pressing **Keep loaded** on each). |
| Preferred GPUs (`prefer_gpus`) | For some models, the GPUs they should live on, in order. Applying the scene writes them as the model's home GPUs (the same as **Edit placement > Home**). A model with no preference keeps its placement. |
| Release other models (`release_others`, on by default) | Every model the scene does not keep is unpinned and unloaded once it is idle. Off: the scene only adds pins and preferences (an "add-on" scene). |
| Timetable (optional) | Days of the week, a start time and, optionally, an end time. |

## Applying never interrupts work

When a scene is applied:

1. Preferred GPUs are written first, so the models it pins load where you want them.
2. Models the scene keeps are pinned and load at once.
3. With **Release other models** on, every other model is unpinned. Then, for each one that is loaded:
   - **idle** (no running job, nothing waiting for it, not loading): it is unloaded now;
   - **busy**: it is put in a queue and unloaded as soon as it goes idle. Its running jobs finish normally.
   - **always on** (it has a minimum replica count, such as a default language model or OpenJev): it is left alone.

A queued model is dropped from the queue (and stays loaded) if it is pinned again in the meantime, by hand or by
another scene. You can also forget the whole queue with **Keep them** on the yellow note in the Scenes card
(`DELETE /api/pool/scenes/pending`).

The app always shows a **preview** of these steps before you confirm. External reservations are never touched.

### Scenes with a model that takes every GPU

A scene may keep an exclusive model (an LLM with `split_gpus`, see [GPU-POOL.md](GPU-POOL.md)), for example
**DeepSeek mode**: `keep_loaded: ["deepseek-v4-flash"]`, release others on. Applying it releases everything else as
above; the always-on models (the default LLM, OpenJev) are not unloaded by the scene, but they give their GPUs to the
exclusive model once they are idle, and the preview says so. Busy work is never cut off: the model loads when every
GPU of its group is idle. To go back, apply a scene that does not keep it (for example **Normal**: keep nothing,
release others on): the model is unloaded once idle and the always-on models load again.

## Timetables

A timetable works like the thermal quiet hours: at the start time, on the chosen days, the scene is applied. With an
end time, the pool is put back the way it was before the start: the models that were pinned are pinned again, the
preferred GPUs go back to what they were, and the scene's own models are released (idle ones now, busy ones later).
An end earlier than the start is the next morning.

- Times are in the server's time zone unless the scene names one (`timezone`, an IANA name such as `Europe/Berlin`).
- The timetable is checked every 15 seconds. A start or end that passed while the server was down is still applied
  if it is less than an hour old; older ones are skipped.
- If you apply another scene by hand while a timetabled scene is in force, the end of the timetabled scene does
  nothing: your choice wins.
- Two scenes may share a start time; they are applied in id order, so the last one wins. At the same minute an end is
  handled before a start, so back-to-back scenes ("Agent day" 09:00-18:00, "Render night" 18:00-07:00) hand over
  cleanly.

## Where scenes are stored

In the database (`settings` table, keys `pool.scenes` and `pool.scenes.state`), not in `config.json`: they are not a
setting of the pool but a list of presets. Applying a scene goes through the pool's own controls, so the running
scheduler sees every change straight away. What applying writes (pins in `pool.pinned`, home GPUs) is saved in
`config.json` as usual, exactly as if you had pressed the buttons yourself.

## API

All routes need the `admin` scope. Shapes: `PoolScene`, `PoolSceneInput`, `PoolScenePlan`, `PoolSceneApplyResult` and
`PoolScenesStatus` in `packages/shared/src/pool-scenes.ts`.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/pool/scenes` | `{scenes, active, pending, upcoming, restore, zone}` |
| POST | `/api/pool/scenes` | Create. Body: `{name, description?, icon?, keep_loaded?, prefer_gpus?, release_others?, timetable?}`. 201 with the scene. The id is made from the name |
| GET | `/api/pool/scenes/{id}` | One scene |
| PUT | `/api/pool/scenes/{id}` | Replace (same body as create) |
| DELETE | `/api/pool/scenes/{id}` | Delete. Models it pinned stay as they are |
| GET | `/api/pool/scenes/{id}/preview` | `{scene, steps}`: what applying would do now. Changes nothing |
| POST | `/api/pool/scenes/{id}/apply` | Apply now. Answers the steps taken |
| DELETE | `/api/pool/scenes/pending` | Forget the unloads waiting for busy models |

A step is `{model, action, reason?, gpus?, from_gpus?}` with `action` one of `pin`, `prefer`, `release`, `unload`,
`queue`, `keep`, `skip`. Unknown models, external reservations and GPUs that do not exist are refused when a scene is
saved (400) and skipped (with a reason) if they disappeared before it is applied.

```
$ curl -s -X POST $MOONPIE_URL/api/pool/scenes -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
    -d '{"name":"Agent day","icon":"bot","keep_loaded":["qwen"],"timetable":{"start":"09:00","end":"18:00","days":[1,2,3,4,5]}}'
{"name":"Agent day","description":"","icon":"bot","keep_loaded":["qwen"],"prefer_gpus":{},"release_others":true,
 "timetable":{"enabled":true,"start":"09:00","end":"18:00","days":[1,2,3,4,5],"timezone":null},"id":"agent-day",...}
$ curl -s -X POST $MOONPIE_URL/api/pool/scenes/agent-day/apply -H "Authorization: Bearer $ADMIN_KEY"
{"scene":"agent-day","steps":[{"model":"qwen","action":"pin"},{"model":"image","action":"unload"},
 {"model":"music","action":"queue","reason":"1 running job: unloaded once idle"}],"applied_at":1764316800,"source":"manual"}
```

(Shapes from the integration test `apps/server/test/pool/scenes-routes.test.ts`; the model names are examples.)
