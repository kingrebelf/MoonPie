# The job queue page

The **Job queue** page (`/queue` in the web app, under *Run* in the menu) shows every generator job the server is
working on right now: images, cutouts, 3D, sound, music, video, voice and avatar jobs, from every user and every API
key. Only owners and admins see it (it needs the `admin` scope). The Monitor's *Generators by kind* panel and the
desktop app's *Server* screen link to it.

**Only mine / Everyone.** The page starts on *Only mine*: your own account's jobs (and, for the owner, work no
account stands behind). Switch to *Everyone* for every user's; the choice is remembered for your account. The totals
follow the switch; the model cards' capacity and *Who is waiting* stay server-wide. The API is `owner=me|all`
([API.md](API.md#whose-jobs-a-list-shows)).

## What you see

- **Totals** at the top: how many jobs are running, loading their model, and waiting, and how long the oldest one has
  waited.
- **One card per model**, busiest first. The coloured bar and badge show the kind; the little slot bars show how many
  of the model's slots are in use. Inside, running jobs come first (with a progress bar and the GPU they run on), then
  the waiting jobs in the order they will be served (`#1`, `#2`, ...), each with its owner, age and why it is waiting.
- **Priority class** of each job: *Interactive* (served first), *Standard* (the usual) or *Batch* (runs when nothing
  more urgent waits, and moves up on its own after a while; see `settings.queue.aging_s`).
- **Helper jobs** (thumbnails, exports and bakes the server starts by itself) are marked *helper*; a switch hides them.
- **Incognito jobs** show as *Private job (incognito)*: their prompt and name are never sent to this page.

The page updates live through a server-sent event stream. If the stream drops it falls back to refreshing every few
seconds and tries the live feed again every 10 seconds (the badge in the corner says *Live* or *Polling*).

### Who is waiting

Above the lanes, **Who is waiting** lists every user account with work waiting or running, in the order the queue
serves them (rank, then name), with language-model requests counted too (`accounts` in the snapshot). Each job also
names the person behind its key and their rank (`owner.account`). See [ACCOUNTS.md](ACCOUNTS.md) for how class and
rank decide the order.

## What you can do

| Action | What happens |
| --- | --- |
| **Move to the front** (arrow-to-top button) | The job becomes the next one its model serves, ahead of every class. It is moved to *Interactive*. Other jobs of the same owner stay where they were. |
| **Change priority** (gauge button) | The job moves to that class and joins it as if it had just arrived there, in its owner's fair turn. Demoting works too. |
| **Cancel** (circle-x button) | A waiting job leaves the queue at once. A running job is stopped (you are asked first, because its work so far is lost). The owner sees the job as cancelled. |
| **Cancel many** | Tick jobs (or use *Select all waiting*, or the list button on a model card to select its jobs) and press *Cancel N jobs*. The page sends a large selection to the server in parts of 200. |

Moving a job only changes the order. The usual rules still apply: a job whose API key is already at its
`max_concurrent` limit, or that needs a GPU no free slot offers, still waits for that. A move never shortens how long a
job may wait before it times out (`settings.queue.max_wait_s`); moving it to a class with a longer limit extends it.
A job moved up out of *Batch* is no longer held back by a quiet thermal profile's batch hold.

Only jobs that are waiting in a model's queue can be moved. A job that is running, is still being prepared (a PBR bake
waiting for its inputs) or runs on the CPU can only be cancelled.

**Cancel all waiting** (with *Everyone* shown): the ban button in a model's header cancels every job still waiting for
that model; the one beside a person under "Who is waiting" cancels every generator job of theirs still waiting
(language-model requests are not touched). Nothing is asked first: a bar says how many jobs will be cancelled and
counts down 10 seconds, with **Undo**. The jobs stay in line meanwhile (marked "Cancel pending"); when the time is
up, those still waiting are cancelled, and one that started meanwhile is left alone.

Every action is written to the audit log (`queue.move_top`, `queue.priority`, `queue.cancel`, `queue.cancel_many`,
`queue.cancel_waiting`, `queue.cancel_waiting_undo`, `queue.cancel_waiting_done`).

## API

All routes are on the `full` listener only and need the `admin` scope (an owner/admin session or a key with `admin`).
Shapes are in `packages/shared/src/admin-queue.ts`.

| Route | Does |
| --- | --- |
| `GET /api/admin/queue` | The snapshot: `jobs`, `models` (slots and waiting per model), `totals`, `generated_at`. |
| `GET /api/admin/queue/events` | Server-sent `snapshot` events: one at once, then on every change (at most every 0.4 s) and at least every 5 s. |
| `POST /api/admin/queue/{id}/top` | Move to the front. Answers `{ ok, id, class, position }` (`position` 0: it started at once). 409 when the job is not waiting. |
| `POST /api/admin/queue/{id}/priority` | Body `{ "class": "interactive" \| "standard" \| "batch" }`. Same answer as `top`. |
| `POST /api/admin/queue/{id}/cancel` | Cancel one job, queued or running. 404 unknown id, 409 already finished. |
| `POST /api/admin/queue/cancel` | Body `{ "ids": [...] }` (1 to 200). Answers `{ results: [{ id, ok, state, error }] }`; one bad id does not stop the others. |
| `POST /api/admin/queue/cancel-waiting` | Body `{ model?, account?, key?, user?, undo_s? }`: cancel every job still waiting that matches, after `undo_s` (default 10, at most 60). Answers `{ batch, ids, cancel_at, undo_s }`; 404 when nothing waits. |
| `POST /api/admin/queue/cancel-waiting/{batch}/undo` | Take it back before `cancel_at`; 404 once it ran. A restart drops a pending one (nothing is cancelled). |

```bash
curl -s -H "Authorization: Bearer $MOONPIE_ADMIN_KEY" $MOONPIE_URL/api/admin/queue | jq '.jobs[] | {id, model, state, position, class}'
curl -s -X POST -H "Authorization: Bearer $MOONPIE_ADMIN_KEY" $MOONPIE_URL/api/admin/queue/img_abc123def456ghi789jk/top
```

## How it works

Each model has its own fair queue (`apps/server/src/queue/fair-queue.ts`): priority classes, weighted fair turns
between keys inside a class, and aging. `FairQueue.reprioritise` is the one new operation. *Move to the front* gives
the entry a virtual finish time just below the smallest in the top class, without touching the key's fairness tag, so
nobody else's turn changes. *Change priority* re-stamps the entry in the new class as a new arrival. `QueueManager`
then extends the wait deadline if the new class allows longer, and dispatches at once in case the job can now take a
free slot. The job's class is saved in the `jobs` table so a retry keeps it.
