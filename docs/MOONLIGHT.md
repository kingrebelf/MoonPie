# Moonlight Shift

Leave wishes during the day. The idle GPUs work through them at night, and the results wait on a breakfast tray in
the morning, with the best few marked.

Web UI: **Workflows → Moonlight Shift**. Routes: [API.md](API.md#moonlight-shift). Settings:
[CONFIGURATION.md](CONFIGURATION.md#moonlight). Shapes: `packages/shared/src/moonlight.ts`. Server module:
`apps/server/src/moonlight/`.

## Leaving a wish

- **The moon button.** Beside every Create button in the Studio (images, 3D, sound, music, video) and beside Bake on
  a [recipe](RECIPES.md) sits a moon: *Do it tonight*. The request, exactly as the form made it, goes on the wish
  list instead of running now.
- **In words.** On the Moonlight Shift page type what you want: "20 logo ideas for the bakery", "six lo-fi songs for
  the shop", "3D versions of my starred robots". A note ("flat, two colours") can go with it over the API.
- **By text.** In a linked chat: `/wish 20 logo ideas for the bakery`. `/wish` alone shows the list
  ([CHANNELS.md](CHANNELS.md)).

Each wish shows a rough estimate, and the list its totals: GPU time, electricity and disk. The estimate comes from
this server's own last finished jobs of each kind; until it has made a few, from rules of thumb (the page says which).
Electricity is GPU time times the power cap of the thermal profile (or `moonlight.watts_per_gpu`).

## The night

At `moonlight.start` (01:00 by default, on the days you chose) the shift opens and takes the waiting wishes in the
order they were left, everyone's together:

- A **studio request** runs as it was left. A **recipe** runs as a recipe (its "pick one" steps take the first).
- A wish **in words** is planned first: its kind and count are read from the words ("20 … ideas" is 20 pictures,
  "songs" is music, "3D" is 3D), then the language model writes that many different prompts for it. Without the
  model the wish runs from its own words with different seeds. "3D versions of my starred …" makes a model of each
  starred picture; other 3D wishes paint, cut out and model each idea.
- Every job is made as the person who left the wish (their scopes, quota and accounting) and always in the `batch`
  queue class.

Rails, checked before each job is started:

| Rail | Setting | What happens |
| --- | --- | --- |
| The window | `start`, `end`, `days`, `timezone` | Past `end` nothing new starts, jobs still waiting in the queue are cancelled, a job that is running finishes |
| People first | `yield_to_people` (on) | While someone has a job of their own waiting or running, the shift starts nothing ("Paused for someone") |
| Quiet hours | `run_in_quiet_hours` (off) | While the thermal quiet hours are in force the shift waits, so the fans stay quiet |
| GPU time | `max_gpu_hours` (4) | Summed over cards from the night's finished jobs; reached: nothing more starts |
| Job cap | `max_jobs` (80), `max_jobs_per_wish` (24) | "200 logo ideas" is cut to 24 and says so |
| At once | `parallel` (3) | Jobs in flight; one wish after another |

It can never get in a person's way: batch work is last in every queue and the first the pool gives up, and the shift
holds its next jobs back while a person is at work. A wish that was not reached stays on the list for the next
night. If the server restarts mid-shift, jobs that were going are followed to their end; unstarted work of a wish
that had begun is dropped and the wish says so.

The owner can also press **Run now** (work through the list at once, with the same rails except the clock) and
**Stop**.

### Pool scenes

The shift does not switch pool scenes itself. If you want different models kept loaded at night, give a scene a
timetable that matches the window ([POOL-SCENES.md](POOL-SCENES.md)); the documented "Render night" example fits.

## The morning

When the shift ends, for each person who had wishes that night:

1. **The judge** (`moonlight.judge`, on): each wish's pictures, video posters and 3D previews are shown to the
   vision model with the wish ("which three best match?"), at most 12 per wish; its choices become **top picks**
   with a few words why. Sounds, songs and speech get no picks. If the model does not answer, nothing is picked.
2. **A dated collection** in the Library, "Moonlight · 2026-12-03", holds everything of the night.
3. **A message** (`moonlight.notify`, on) goes to the person's linked chats with what was made and the picks
   attached.

The **breakfast tray** on the page shows each night: every result, top picks first. Keep (the tick) or toss (the
bin) one by one; a tossed result is deleted at once, in the Library too. **Keep picks, toss rest** keeps the top
picks and whatever you kept, and deletes the others. "See all in the Library" opens the collection: the judge never
hides anything.

**Expiry.** Results still undecided after `moonlight.expire_days` (14) are deleted; the tray says on which date.
Anything kept is never deleted by this. 0 turns expiry off.

## Surprise me

With the switch on (per account, if the owner allows it with `moonlight.allow_surprise`), a night on which your wish
list is empty makes one new take of each of your `surprise_jobs` (6) most recent starred pictures, sounds, songs and
clips: the same request with a new seed.

## What was chosen, and what is not built

- The night runner is a timer in the server with one planning call per wish, not an agent session in a project: the
  job cap is exact and a night cannot wander. Recipes cover wishes that need several steps.
- OpenJev is not used for scoring; the vision model judges pictures only.
- The electricity figure is an estimate from the power cap, not a meter reading of the night.
- There is no moon button on the Voice and Avatar panels.
