# The GPU pool

One scheduler owns every GPU of the machine. It decides which model is loaded on which card, when a model has to
make room for another, and when the LLM may spread over idle cards. This page explains the rules in plain words,
walks through real situations, and lists every setting.

The rules are implemented in one pure function, `decide(state, now, tunables)` in
`apps/server/src/pool/decide.ts`. Every statement on this page was checked against that file. The executor
around it (`scheduler.ts`) observes GPUs and queues, calls `decide`, and carries out the actions.

Related: [CONFIGURATION.md](CONFIGURATION.md#pool) (every key), [OPERATIONS.md](OPERATIONS.md) (draining,
pinning, failures), [API.md](API.md#pool-admin) (routes).

## Words

| Word | Meaning |
|---|---|
| Model | Anything that needs VRAM: an LLM (`models.llm[]`), a generator worker (`pool.models`: `image`, `cutout`, `3d`, `sound`, `sound-sa3`, `video`, `avatar`, `voice`), or an external reservation (`pool.externals`) |
| Replica | One loaded copy of a model: one `llama-server` or one worker process, on one GPU (or a pair). Ids look like `image@gpu2`, `video@gpu2+1`, `qwen3.8-27b@gpu0`, `3d-post@cpu` |
| Home | The GPUs a model belongs on (`home`). A replica anywhere else is **borrowed** |
| Eligible | Every GPU a model may use, in order of preference, home first |
| Capacity | Jobs a replica runs at once (for an LLM: its parallel slots) |
| Demand | What waits in a model's queue: how many jobs, the highest class among them, the age of the oldest |
| Class | `interactive` > `standard` > `batch`, from the API key (or lowered per request) |
| Priority | A number per model. Higher wins a tie and is evicted later |

Priorities by default: a generator's is `100 - 10 x` the legacy priority in its manifest, an LLM's is
`60 + models.llm[].priority`. With the shipped manifests: `3d` 100, `image` 90, `sound` and `sound-sa3` 80,
`cutout` 70, LLM 60, `video` 50, `avatar`, `voice` and `render` 40.

A manifest's home GPU counts as a home only for a model without an idle TTL. `video`, `avatar`, `voice` and
`render` have an idle TTL, so they have no home: they are loaded on demand, always borrow, and leave when idle.

A render ([RENDER.md](RENDER.md)) uses several GPUs without any special rule: it is split into pieces, each a job
of the one-GPU model `render` (up to three replicas), and at most as many pieces as the user asked for GPUs wait at
a time, so the pool scales `render` out to that many cards when they are free. Each piece carries
`exclude_gpus: [0]` (see [per-job GPU constraints](#per-job-gpu-constraints)) unless
`generators.render.allow_gpu0` is on.

## How it decides

The scheduler runs every `tick_ms` (1 s), and at once when a queue or a replica changes. Each run does five
things, in this order. Two additions have their own sections below:
[taking turns with a minimum replica](#taking-turns-with-a-minimum-replica) and
[per-job GPU constraints](#per-job-gpu-constraints).

### 1. Replicas that must go

A replica whose model was removed from the config, or whose GPU an admin drained, gets no new jobs. It is
unloaded as soon as it is idle.

### 2. Idle replicas that have outstayed their welcome

Only models with nothing waiting are looked at. Borrowed replicas go first, then the least recently used.

- A **borrowed** replica is unloaded after `idle_ttl_s` idle. With `idle_ttl_s: 0` it stays until someone needs
  the GPU.
- An **extra LLM replica** (beyond the first) is unloaded after `scale_in_idle_s` idle (or its own `idle_ttl_s`,
  if that is shorter).
- A model **at home** with one replica stays loaded until the GPU is needed, unless it has an idle TTL of its
  own.
- The replicas that make up `min_replicas` (or a pin) are never candidates.
- With **`idle_ttl_follows_use`** (off by default) the idle time is a lower bound, not a deadline: a replica past
  it is unloaded only when another model asks for one of its GPUs this tick (a waiting job, a minimum replica, a
  scale-out, a warm start, a job that must move) or when admissible host RAM is below `host_ram_reserve_mb` +
  `idle_follow_ram_floor_mb` (16384 MiB). Otherwise it stays, and its next request needs no load. A model that asks
  for the card evicts the idle replica at once as before; VRAM that programs outside Moon-Pie want does not count
  as a claim, so leave it off when such programs need cards that idle models would keep.

### 3. Who needs a replica

Every model falls into at most one group:

| Group | Condition |
|---|---|
| **starving** | Jobs are waiting and the model has no replica at all. Also: jobs are waiting that none of its replicas can run because of a [per-job GPU constraint](#per-job-gpu-constraints), and the model is below `max_replicas` |
| **min** | Fewer replicas than `min_replicas`, or pinned by an admin and not loaded |
| **scale** | Jobs are waiting, more of them than free slots (counting replicas still loading), the oldest has waited `scale_out_wait_s`, and the model is below `max_replicas` |
| **warm start** | `pool.models.<id>.warm_start` is on, the model has a home GPU, no idle TTL, no replica, and nothing to do (see [Warm start](#warm-start)) |

They are served in this order: starving first, then min, then scale, then warm start. Within a group: the higher class first,
then the longest wait, then the higher priority.

A model that is unhealthy, or backing off after a failed load, is skipped; the reason is shown.

### 4. Finding a GPU

For each model that needs a replica the scheduler looks at its eligible GPUs and works out the cheapest way to
make room on each:

| Cost | What it takes |
|---|---|
| 0, free | Enough free VRAM already. Free = the GPU's size, minus what other processes use, minus the reservations of the replicas on it |
| 1, evict | Unload residents that are **idle**. Borrowed first, then lowest priority, then least recently used, and only as many as needed |
| 2, drain | Only for a **starving** model: tell **busy** residents to finish their running jobs and take no new ones, then hand the GPU over |
| 3, a minimum replica yields | Only for a **starving** model: another model's minimum replica gives up its home GPU. The last resort; see [taking turns](#taking-turns-with-a-minimum-replica) |

The cheapest GPU wins; between equals, the model's own order of preference. One special case makes the pool
drift home: taking back your **home** GPU from idle **borrowers** counts as cost 0.

When may an **idle** resident be evicted?

- Never an external reservation, never a replica that is loading or unloading.
- If nobody is queued for it: yes. (Except within `min_residency_s` of its load, unless the newcomer serves a
  higher class than anything the resident has waiting.)
- If it has jobs queued (it is idle only for an instant): only for a starving model, and only if the resident is
  a borrower on the newcomer's home GPU, or the newcomer's class is higher, or rotation is due (below).
- A borrower on the home GPU of a model that keeps a minimum (`min_replicas` of 1 or more) and has just lost its
  last replica is not evicted inside its own first `min_residency_s` while it still has work, unless the home
  model's class is higher. See [taking turns](#taking-turns-with-a-minimum-replica).
- A model's **minimum replica on its home GPU** follows the ordinary rules above for a starving model that is
  **also at home on that GPU** (this is what lets two LLM models that share GPU 0 swap). For any other model it
  takes turns, as a last resort: see [taking turns](#taking-turns-with-a-minimum-replica).

When may a **busy** resident be drained (for a starving model only)?

- A borrower on the newcomer's home GPU: always. The home model gets its card back.
- A resident whose queued work is of a lower class than the newcomer's: yes. A resident with nothing queued
  behind its running jobs counts as lower than any waiting job, because it is about to be idle anyway.
- Otherwise not within `min_residency_s` of its load.
- Otherwise only when **rotation** is due: the resident has kept a GPU that a starving model is blocked on for
  `max_service_s`. A long queue of one kind cannot hold a card for ever.
- A busy minimum replica on its home GPU, asked by a model that is not at home there: drained at once only for
  a class above the work it still has queued; otherwise never inside `min_residency_s`, and then by rotation
  after `max_service_s`. Busy with nothing queued does not count as "about to be idle" here: an agent between
  two model calls looks like that.

Draining is not killing. The resident's running jobs finish. Idle residents on the same GPU are held back with
it so they do not start new work. When all of them are idle the switch happens in one step.

Things the scheduler never does: evict a busy replica, exceed a GPU's VRAM, touch an external reservation, act
on a GPU that is in the middle of a switch, place on a draining GPU, place on a GPU the model is avoiding after a
failed load.

**Host RAM.** Before any placement: if available RAM (`MemAvailable`) minus the model's `host_ram_mb` would fall
below `host_ram_reserve_mb`, the model is not started. RAM of loads still in flight is counted. The gate is
skipped for a model that declares no `host_ram_mb` and when the available RAM cannot be read. The live numbers
are `host.ram_available_mb` and `host.ram_reserve_mb` in `GET /api/pool`.

**Two-GPU models** (`gpus_per_replica: 2`, `pairs: [[primary, partner]]`): the scheduler plans both cards of a
pair together. Once a job has waited `solo_after_s`, one card is allowed as well, and it is chosen when it is
strictly cheaper than the pair. `solo_after_s: -1` means never solo. One process serves the pair
(`CUDA_VISIBLE_DEVICES=<primary>,<partner>`).

**Groups of four** (`quads: [[primary, b, c, d]]`, `quad_when`): a two-GPU model whose worker can also run on four
GPUs (its manifest says `gpus_per_replica_max: 4`; today the video worker) is offered a group of four first. The
default group is its first four eligible GPUs. `quad_when` decides when the group is taken: `free` (default) only
when all four cards have the room right now, with nothing unloaded for it; `idle` also when idle models have to be
unloaded (they load again on their next request); `never`. A group of four never drains busy work and never makes
a job wait: when it cannot be had at once, the pair rules above run exactly as before, so the model gets or waits
for a pair (and one card only under `solo_after_s`). On a machine where a chat model stays loaded on one card, four
are free only while that model is unloaded, unless `quad_when` is `idle`. The replica is one process with four ids
in `CUDA_VISIBLE_DEVICES`, named `<model>@gpu<a>+<b>+<c>+<d>`; each card is gated with its own `vram_mb_by_gpu`.
When a load (or a job) on four fails, the cards are not put on the avoid list: the model keeps away from groups of
four for half an hour and its next try is a pair, so a problem with four never takes the model away altogether.

**CPU workers** (`gpus_per_replica: 0`, for example `3d-post`) need no GPU and start at once (the RAM check still
applies).

### 5. Saying why

Whatever still waits gets a reason in words. Reasons are in `GET /api/pool` (`decisions`,
`queues[].waiting_reason`, and the last 200 changes in `decision_log`) and on the waiting job
(`waiting_reason`). When several GPUs were tried, up to three different reasons are joined with `; `.

| Reason (the text `decide.ts` builds) | Meaning |
|---|---|
| `waiting for GPU 2: image busy (2 jobs); rotation in 212 s` | The resident may not be drained yet; it is when the rotation clock runs out |
| `waiting for GPU 2: image busy (1 job), loaded 12 s ago (min residency 60 s)` | The resident is inside its residency |
| `waiting for GPU 1: qwen3.8-27b is finishing 2 jobs` | The resident is draining for this model; the switch follows |
| `waiting for GPU 2: image has 3 jobs waiting` | An idle resident with a queue of the same or a higher class |
| `waiting for GPU 0: qwen3.8-27b keeps its minimum replica here until it has been idle for 14 s more` | Turn-taking: `min_yield_idle_s` is not over |
| `waiting for GPU 0: qwen3.8-27b is pinned here by an admin` | A pinned model at home does not yield |
| `waiting for GPU 0: image took its turn 20 s ago (min residency 60 s)` | The home model waits for the visitor's turn to end |
| `waiting for GPU 0: deepseek-v4.1-flash was used 40 s ago; qwen3.8-27b returns after 860 s more` | The home model only wants its minimum replica back; the visitor keeps the card for its stay after its last use (`min_return_idle_s`, `return_idle_s`) |
| `waiting for GPU 3: not enough VRAM (2100 MiB free, 22000 MiB needed)` | Nothing on the card can leave and what is free is too little |
| `GPU 3 has 26368 MiB usable (6400 MiB used by other processes); video needs 30000 MiB` | The card is too small for the model next to foreign use |
| `GPU 2 is being drained`, `GPU 2 is in the middle of a switch`, `avoiding GPU 2 for 540 s after a failed load` | The card cannot be used right now |
| `GPU 1 is being kept for 3d, which has jobs and no replica` | A scale-out may not take a card a starving model waits for |
| `GPU 3 is excluded for the waiting 3d job` | A per-job GPU constraint |
| `a waiting 3d job cannot run on GPU 3 (it must not use GPU 3); 3d moves when it is idle, or in 212 s` | The model is at `max_replicas` on a card the job may not use |
| `a waiting 3d job cannot run on any GPU of this machine: it needs 40000 MiB of VRAM` | No card satisfies the constraint; nothing is moved |
| `waiting for the partner GPU of video; it runs on one GPU after 180 s of waiting` | A two-GPU model holds out for its pair |
| `host RAM: only 41000 MiB available; video needs 62000 MiB (plus 8192 MiB kept free)` | The host-RAM gate |
| `retrying image in 30 s after a failed load (...)` | Back-off after a failed load |
| `image is unhealthy: ...` | Too many failed loads in a row |
| `video has no eligible GPU` | Nothing in `eligible` (or `pairs`) could even be considered |

The numbers and model names in the table are examples; the wording is the code's.

A GPU that a starving model is blocked on is **kept for it**: no other model may scale out onto that GPU in the
meantime. The clock for rotation starts at that moment for the residents that block it.

### Taking turns with a minimum replica

A **minimum replica** is the last replica that makes up a model's `min_replicas` (or an admin's pin), on one of
the model's home GPUs. In the shipped layout that is the LLM on GPU 0. It is not immune: a model that has jobs,
no replica anywhere, and no cheaper option on any of its eligible GPUs (free VRAM, an idle resident to evict, a
busy one to drain) may take that card. This is what makes a one-GPU machine work without special configuration.

The minimum replica yields to such a model:

- when it has been **idle for `min_yield_idle_s`** (20 s) with nothing queued. Not the moment it is idle: an
  agent between two model calls looks idle;
- when it is busy, or idle with a queue: at once for a **higher class** than the work it has queued; otherwise by
  **rotation** once it has kept the contested card for `max_service_s` (busy: it is drained, running requests
  finish);
- never inside its own `min_residency_s` (a higher class than its queue does not wait for that);
- never to a model that only wants its own minimum or wants to scale out;
- never when an admin **pinned** it (`POST /api/pool/models/{id}/load`).

The home model comes back:

- With none of its requests waiting: once the visitor is idle with nothing queued, past its `min_residency_s`, and
  **unused for its stay**: `min_return_idle_s` (300 s), or the visitor's own `return_idle_s`, or, for a model split
  over several GPUs (DeepSeek), its own `idle_ttl_s`; never longer than the visitor's `idle_ttl_s`. Before this
  rule the home model took the card back 60 s after the visitor's load, and a DeepSeek session with prompts a few
  minutes apart paid a DeepSeek load and a 27B load for every prompt. That is what `min_replicas: 1` means; set
  `min_replicas: 0` to load the model on demand only. An admin's "Keep loaded" (a pin) does not wait for the stay;
  `min_return_idle_s: 0` restores the old rule.
- With a request waiting: after the visitor's running job, but not inside the visitor's first `min_residency_s`
  while the visitor still has work. A request of a higher class than the visitor's queue does not wait for that.

So under a flood of generator jobs and a trickle of LLM requests on one card, each side gets turns of at least
`min_residency_s`, an LLM request waits at most one generator turn, and a generator job waits at most one
rotation. The server's tests replay this (`apps/server/test/pool/decide.test.ts`, "small machines";
`test/pool/soak.test.ts`, "one GPU" and "two GPUs").

### Per-job GPU constraints

A job may need more from its GPU than its model does. Example from the shipped 3D worker: a large PBR bake must
not run on GPU 3, where another process stays resident. A constraint has three optional fields:

| Field | Meaning |
|---|---|
| `exclude_gpus` | GPUs the job must not run on |
| `vram_mb` | VRAM the job needs on its GPU in all, when that is more than the model's reservation there |
| `min_free_vram_mb` | VRAM that must be unreserved on the GPU beside the loaded model |

Where it comes from:

- **Per op, in the worker manifest**: `ops.<op>.gpu`. The three fields apply to every job of the op. `rules:
  [{ over, exclude_gpus?, vram_mb?, min_free_vram_mb? }]` add limits for jobs whose **cost** is above `over`. The
  cost is a number the server computes for the op; for the 3D `bake` op it is
  `target_faces x (texture_size / 4096)^2`.
- **Per op, in the config**: `pool.models.<id>.ops.<op>.gpu`, same shape. It replaces the manifest's entry for
  that op.
- The 3D manifest's older `scheduler_rules.gpu3_pbr_budget` (125000) is read as
  `ops.bake.gpu.rules = [{ over: 125000, exclude_gpus: [3] }]` when the `bake` op declares no `gpu` of its own.
  None of the shipped manifests declares `ops.<op>.gpu` directly.

What the scheduler does with it:

- A job is only given a slot on a replica whose GPUs satisfy its constraint. A constrained job that no free
  replica satisfies does not hold up the jobs behind it.
- Waiting jobs that **none** of the model's replicas can run make the model want another replica on a GPU that
  suits them, exactly as if it had none (group **starving**). Placement then counts the job's own needs:
  `max(model need, vram_mb) + min_free_vram_mb`.
- At `max_replicas` the model cannot grow, so the replica **moves**: it is unloaded at once when it is idle and
  has no other waiting job it could run, and otherwise unloaded (idle) or drained (busy) once the job has waited
  `max_service_s`. Switch cause: `relocate: a waiting 3d job cannot run on GPU 3 (it must not use GPU 3)`.
- A constraint that no eligible GPU of the machine can satisfy is reported and nothing is moved.
- A model with no replica and a mix of constrained and unconstrained waiting jobs first looks for a GPU that
  suits all of them. If there is none, it takes a GPU that only the unconstrained jobs can use.
- `min_free_vram_mb` is checked, not reserved: a small model placed on the same GPU later can use the headroom
  up. The job then waits for another replica like any job its replica cannot run.
- A generator job that waits for a suitable GPU longer than `generators.gpu_constraint_wait_s` (1800 s) fails
  with `model_unavailable`.

CPU workers ignore constraints.

### After a decision: loading, failing, parking

- **Loading**: after an unload the executor waits up to `wait_free_s` for the VRAM to really be free (the driver
  releases memory late), allowing `vram_slack_mb` of slack, then loads. A parked process keeps a CUDA context and
  some cache on its card: when a card is short, the parked processes on it are ended first. If the memory is still
  not free after `wait_free_s`, the load fails with back-off but without avoiding those GPUs (it is not their fault,
  and avoiding them would send the model to another GPU group and evict whoever lives there).
- **Load failure**: the half-loaded process is killed. The model avoids that GPU for `load_retry.avoid_gpu_s`,
  waits `load_retry.backoff_s` (doubling each time: 30, 60, 120 s), and may try another eligible GPU. Whoever was
  evicted for it is brought back by the next decision. Jobs and LLM requests that wait for the model **stay
  queued** during the retries. After `load_retry.max_failures` failures in a row the model is **unhealthy**: its
  queue fails with the reason (`<model> failed to load 3 times in a row; last error: ...`) and new jobs and
  requests get 503 with it. It is tried again after `load_retry.unhealthy_retry_s`, or at once when an admin
  calls `POST /api/pool/models/{id}/load`, which also clears the GPUs the model was avoiding.
- **Worker death** under a ready replica: the replica is removed, its job runs again on a fresh worker
  (`generators.max_attempts` times in all), and the death counts as a failure with back-off but without avoiding
  the GPU.
- **Parking** (`pool.models.<id>.park: true`, workers that support it): an evicted model keeps its process with
  the weights in host RAM and comes back in seconds instead of minutes. A parked process is ended after
  `park_ttl_s`. Parking costs host RAM; `video`, `avatar` and `voice` do not support it.
- **Foreign VRAM**: memory used by processes the scheduler did not start (seen through `nvidia-smi`) is
  unavailable, minus what is declared in `pool.externals`.
- **Externals** (`pool.externals`): VRAM of processes Moon-Pie never starts or stops. It is reserved and never
  evicted.
- Every load, unload, eviction and rotation is a row of the switch log, with its cause and duration:
  `GET /api/pool/switches`.

## LLM elasticity

The LLM keeps `min_replicas` on its home GPU. When its queue stays deeper than its free slots for
`scale_out_wait_s`, it adds a replica on another eligible GPU (`pool.llm.<id>.eligible`), up to `max_replicas`.
For scale-out it only takes free VRAM or evicts idle residents nobody is queued for; it never drains a busy
model and never takes a GPU that a starving model waits for. Extra replicas go back after `scale_in_idle_s`
idle, or earlier when the home model of the card has a job (it is a borrower there, so it is evicted when idle
and drained when busy).

This is how many agents run at once without starving image, 3D, sound or video work.

### One model over several GPUs (`split_gpus`)

Normally every LLM replica runs on one GPU. A model too big for one card (DeepSeek V4 Flash, 97 GB) can be given
several home GPUs with `split_gpus: true`: its one replica then spans all of them (`CUDA_VISIBLE_DEVICES=0,1,2,3`,
llama-server splits the layers), and `vram_mb` is what it needs on each. The pool treats the home GPUs as one group,
like a worker's GPU pair with no solo fallback, and the model is **exclusive**:

- It loads only when every GPU of the group can be freed. It unloads idle residents there (minimum replicas once
  they have been idle for `min_yield_idle_s`), but it never drains a busy one: a running job, a training run or a
  queue keeps it waiting, with the reason shown in the pool view. VRAM used by processes the pool does not run counts
  as taken, as always.
- It is never anyone's "home model" taking a card back: on demand it waits for idle GPUs like a guest.
- While an admin keeps it loaded (pinned, usually by a pool scene such as "DeepSeek mode"), no other model may evict
  or drain it. Requests for other models on those GPUs wait until it is released; the always-on models come back
  on their own once it is gone.
- Give it no minimum replicas, so it loads only when asked for or kept loaded by a scene.
- Released or loaded on demand, it keeps its GPUs until it has been unused for its `idle_ttl_s` (or `return_idle_s`)
  when the home models of those GPUs only want their minimum replicas back; a request for one of them takes its
  card back at once.

### Warm start

After a restart every generator is loaded by its first job, which waits for the load (image about 80 s, sound 80
to 120 s, 3D 3 to 4 minutes; these loads are CPU-bound, so faster disks do not help). A model with
`pool.models.<id>.warm_start: true` is loaded ahead of its first job instead, with cause `warm start`:

- only on its **home GPU**, and only on VRAM that is free now: it never evicts or drains anything, and never takes
  a GPU kept for a model that waits;
- only once the scheduler has run for `warm_start_delay_s` (60 s), so the LLM's minimum replica and the first
  requests go first, and only while the pool is quiet: no job waits for any model and nothing else is loading or
  draining. So warm starts load one at a time;
- the host-RAM gate applies as for any load (quietly: no reason is shown);
- only for a one-GPU model with a home GPU and no idle TTL (an idle TTL would unload it and the warm start load it
  again).

Afterwards it is an ordinary home replica: it stays until its GPU is needed, gives it up like any idle home model,
and warms again once the card is free. Its host RAM is taken while it is loaded: a model that needs most of the
host's RAM (DeepSeek V4.1) waits for host RAM, and idle home replicas with no idle TTL do not leave for that by
themselves, so do not combine warm starts with such a model unless the RAM covers both.

### CUDA MPS (optional, off)

Several model processes on one card (the voice worker's extra Chatterbox copies, two small models side by side)
take turns on the GPU. With an NVIDIA MPS control daemon running for that card, the kernels of its clients can
overlap. Moon-Pie only **joins** a daemon; it never starts, stops or watches one:

- `pool.mps_pipe_dirs` maps a GPU index to the pipe directory of the daemon the owner runs for that card;
- `pool.models.<id>.mps: true` makes the workers of that model (one-GPU replicas only) start with
  `CUDA_MPS_PIPE_DIRECTORY` of the card they are placed on, but only while the daemon's `control` socket exists
  there. Without it the worker starts as before (time-sliced) and the server log says why
  (`worker starts without CUDA MPS`).

Workers get a minimal environment, so a `CUDA_MPS_*` in the server's own environment never reaches them, and a
model without `mps` never joins a daemon on a custom pipe directory. Limit a client's share of the SMs with
`pool.models.<id>.spawn.env.CUDA_MPS_ACTIVE_THREAD_PERCENTAGE` if needed.

Only worth trying when batched voice parts (OPT-07 step 2) are not used, since batching gives the same overlap
inside one process, and only with a measured gain. **Owner steps** (not done by Moon-Pie, no restart of Moon-Pie
needed beyond the usual pool settings change):

1. Pick the cards (the voice GPUs 1 to 3 here). Make sure nothing else that should *not* share a context runs on
   them; everything that joins the daemon shares one GPU context: a fatal GPU error in one client (an illegal
   address, a device-side assert) can end the other clients on that card, and VRAM is not isolated between them.
2. Optional, needs root: `sudo nvidia-smi -i <gpu> -c EXCLUSIVE_PROCESS` makes the card accept only the MPS server
   (then every CUDA program on it must join the daemon, including models without `mps`, which would fail to
   load). Leaving the card in `DEFAULT` mode lets non-MPS processes run beside the MPS server, time-sliced as
   today. `DEFAULT` is the safer start.
3. Start one daemon per card as the user the workers run as, each with its own
   directories, never the default `/tmp/nvidia-mps` (every CUDA program would try to join it):

   ```sh
   for gpu in 1 2 3; do
     dir=/run/user/$(id -u)/moonpie-mps/$gpu; mkdir -p "$dir/pipe" "$dir/log"
     CUDA_VISIBLE_DEVICES=$gpu CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_MPS_PIPE_DIRECTORY=$dir/pipe \
       CUDA_MPS_LOG_DIRECTORY=$dir/log nvidia-cuda-mps-control -d
   done
   ```

   Start them before the workers that should join: a worker already running keeps its own context until it is
   restarted (unload it from the Pool page, or wait until it leaves the card).
4. Set `pool.mps_pipe_dirs` to `{"1": "/run/user/<uid>/moonpie-mps/1/pipe", ...}` and `pool.models.voice.mps: true`
   (edit `config.json` and restart, or `PATCH /api/pool/models/voice` for the model flag).
5. Benchmark with the protocol of [benchmarks/voice-throughput.md](benchmarks/voice-throughput.md) with the same
   copies and requests as the baseline, and watch `vram_foreign_mb` of those GPUs in `GET /api/pool`: the
   `nvidia-cuda-mps-server` process is not Moon-Pie's and its few hundred MiB count as foreign VRAM.
6. To stop: set `mps` back to false (or remove the pipe directories from the config), unload the model, then
   `echo quit | CUDA_MPS_PIPE_DIRECTORY=<dir>/pipe nvidia-cuda-mps-control` per card, and set the compute mode back
   to `DEFAULT` if step 2 changed it.

### Swarm pre-warming

A client that runs many sessions at once (swarm mode, an orchestrator session) marks its requests with
`X-MoonPie-Swarm: <id>` and `X-MoonPie-Swarm-Size: <sessions>`. The demand of a model then carries
`swarm: { sessions, gpus }` (the sessions of every live swarm, each capped per key by `pool.swarm`), and `decide`
adds a `scale` want **before** the queue is deep: while the live and loading replicas have fewer slots than the
swarms want, the model may add a replica, but only on `pool.swarm.gpus` (all eligible GPUs when null), only on free
VRAM or by unloading idle residents with nothing queued, and never on a GPU a starving model is blocked on. So a
generator's home card is used while the generator is idle and handed back (the swarm replica is a borrower there)
the moment a job arrives. While a swarm lasts, the replicas it asked for do not scale in; `pool.swarm.idle_s` after
its last request they go back after `scale_in_idle_s` as usual. The cause in the switch log is
`swarm: pre-warm for the announced sessions`. `GET /api/pool` lists the live swarms in `swarms[]`. Host RAM: an LLM's
`cache_ram_mb` (its prompt cache in host RAM) counts against `host_ram_reserve_mb` for every live replica. Details
and limits: [SWARM.md](SWARM.md). Tests: `apps/server/test/pool/swarm.test.ts`.

## Worked examples on a 4-GPU machine

The machine: a generic server with four 32 GB cards, with the GPU homes `moonpie-setup` proposes for it when every
model is installed (and one 6.4 GB program that Moon-Pie does not manage, declared in `pool.externals`):

| GPU | Home of | Notes |
|---|---|---|
| 0 | the LLM (`min_replicas: 1`, `max_replicas: 3`, 4 slots per replica, eligible `[0, 1, 2]`) | |
| 1 | `3d` (needs 24,000 MiB here) | |
| 2 | `image` (22,500 MiB), `cutout` (2,000 MiB) | |
| 3 | `sound` (15,500 MiB), `sound-sa3` (3,000 MiB) | 6,400 MiB reserved for an external process |
| — | `video`: pair `[2, 1]`, 30,000 MiB on GPU 2 and 24,000 on GPU 1, 62,000 MiB host RAM, `solo_after_s: 180`. `avatar`, `voice`: eligible `[1, 2]`. None of the three has a home | |

Defaults: `min_residency_s` 60, `max_service_s` 300, `scale_out_wait_s` 3, `scale_in_idle_s` 120.

### 1. A 3D job arrives while the LLM has borrowed GPU 1

The LLM scaled out earlier and has a second replica on GPU 1. `3d` is not loaded. A 3D job arrives.

`3d` has a job and no replica: it is **starving**. Its eligible GPUs are `[1, 2, 3, 0]`.

- **The borrowed LLM replica is idle.** GPU 1 is 3D's home and the only resident is an idle borrower, so taking
  it back costs 0. Action: unload `qwen3.8-27b@gpu1`, load `3d` on GPU 1. Switch cause: `evict: 3d needs GPU 1
  (job waiting); qwen3.8-27b idle`. The 60 s residency of the LLM replica does not protect it here, because 3D's
  job is of a higher class than anything waiting for the idle replica.
- **The borrowed LLM replica is busy, and so are GPUs 2 and 3.** A busy borrower on the newcomer's home GPU may
  always be drained. Action: drain `qwen3.8-27b@gpu1` with cause `home model 3d needs GPU 1`. The job shows
  `waiting for GPU 1: qwen3.8-27b is finishing 2 jobs`. The LLM's new requests go to its replica on GPU 0. When
  the two requests finish, the switch happens.
- **The borrowed LLM replica is busy, but GPU 2 is free or `image` sits there idle with nothing queued.** Free
  VRAM (cost 0) and evicting an idle resident (cost 1) are both cheaper than draining (cost 2). The 3D job runs
  on GPU 2 as a borrower and does not disturb the LLM. Later, when an image job arrives, `image` takes GPU 2 back
  the same way, and the next 3D load lands on GPU 1 again.

### 2. Twenty agents start at once

Twenty agent sessions send their first model call. The LLM has one replica on GPU 0 with 4 slots.

1. Four requests run; sixteen wait. `X-MoonPie-Queue-Position` tells each client where it is.
2. After `scale_out_wait_s` (3 s) the queue is still deeper than the free slots: the LLM is in the **scale**
   group. GPU 0 already has it; GPU 1 is next in its eligible list. If `3d` is not loaded there, or is idle with
   nothing queued, the LLM loads a second replica (cause `scale out: queue deeper than free slots`).
3. While that replica loads, its 4 slots count as pending. Sixteen waiting is still more than four, so the next
   tick plans a third replica on GPU 2 under the same rule.
4. With three replicas there are 12 slots. Eight requests wait and are served fairly across keys as slots free.
   `max_replicas: 3` stops further growth.
5. An image job arrives while the LLM is busy on GPU 2. `image` is starving and GPU 2 is its home: the LLM
   replica there is drained (`home model image needs GPU 2`), finishes its four requests, and hands the card
   over. The LLM continues on GPUs 0 and 1.
6. When the agents are done the queue is empty. The extra replicas are unloaded after 120 s idle (`scale in:
   queue drained`). The replica on GPU 0 stays.

Two limits outside the pool also apply to this scenario. Server-side agents are capped by
`agents.sessions.max_concurrent` (16 on the server) and `max_concurrent_per_key` (4 per key): with the defaults,
twenty sessions under **one** key run four at a time and the rest wait as `queued` sessions. Fleet tasks ask for
the `batch` class, so interactive chat traffic is served before them. See [AGENTS.md](AGENTS.md#limits).

### 3. Video wants its pair while image is busy

A video job arrives. `image` is rendering on GPU 2; `3d` sits idle on GPU 1.

1. **RAM first.** Video needs 62,000 MiB of host RAM. If available RAM minus that is under the reserve, nothing
   else is tried: `host RAM: only 41000 MiB available; video needs 62000 MiB (plus 8192 MiB kept free)`. The job
   waits until RAM is free (often: until a parked model's `park_ttl_s` runs out or another model unloads).
2. **The pair `[2, 1]`.** GPU 1: `3d` is idle with nothing queued, so it can be evicted. GPU 2: `image` is busy.
   - If nothing is queued behind image's running job, image counts as "about to be idle" and may be drained.
     Action: drain `image@gpu2` and hold `3d@gpu1`, both for `video`. Reason on the job: `waiting for GPU 2 + 1:
     image is finishing 1 job`. When the image is done both are unloaded and video loads on the pair.
   - If image has more jobs queued at the same class, it may not be drained yet. Video waits: `waiting for GPU
     2: image busy (1 job); rotation in 300 s`. GPUs 2 and 1 are now kept for video (the LLM will not scale out
     onto them), and the rotation clock runs.
3. **Solo after 180 s.** Once the job has waited `solo_after_s`, a single card is allowed if it is cheaper than
   the pair. GPU 1 can be had by evicting idle `3d`, which is cheaper than draining: video loads on GPU 1 alone
   (slower, but running).
4. **Rotation after 300 s.** If video is still blocked when image has held the contested card for
   `max_service_s`, image is drained (`rotation: video has waited for GPU 2`), finishes its running job, and video
   gets the card. Image's remaining jobs wait; when video's replica has in turn held the card for 300 s with
   image starving, the card rotates back.

Video has an idle TTL of 1800 s and no home, so after half an hour without video jobs it unloads and the cards
go back to `image` and `3d` on their next job.

### 4. A model fails to load

An image job arrives; `image` loads on GPU 2 and the load fails (a missing weight file, out of memory).

1. The half-loaded worker is killed. A `load` row with `ok: false` and the error goes to the switch log.
2. `image` avoids GPU 2 for 600 s and backs off for 30 s. The job shows `retrying image in 30 s after a failed
   load (...)`.
3. If the load had evicted something (say an idle LLM replica), the next decision brings it back where it has
   demand or a minimum.
4. After the back-off `image` tries the next eligible GPU (`[2, 1, 3, 0]` minus the avoided one). A second
   failure doubles the back-off to 60 s, a third to 120 s.
5. After three failures in a row `image` is **unhealthy**. Its queued jobs fail with the reason; new image
   requests get 503 `model_unavailable` with the reason; `GET /api/pool` lists it under `models` with its health
   and the reason; the monitor counts it in `pool.models_unhealthy`.
6. Fix the cause (the worker log is `$MOONPIE_HOME/logs/image*.log`), then
   `POST /api/pool/models/image/load`. Without that, the pool tries again by itself after 1800 s.

### 5. Two long queues on one card

`sound` (MOSS) is working through 200 queued clips on GPU 3. A request for `sound-sa3` arrives. Both fit on
GPU 3 together (15,500 + 3,000 + 6,400 external is under 32,768), so `sound-sa3` simply loads beside it: free
VRAM, cost 0.

Now a 3D job arrives, GPU 1 is drained for maintenance, and GPUs 2 and 0 cannot be had. 3D needs 22,000 MiB on
GPU 3, which means `sound` has to leave. Sound is at home, busy, with a queue of the same class: it may not be
drained. 3D waits, GPU 3 is kept for it, and the clock starts. After 300 s sound is drained (rotation), 3D runs.
Sound is now starving with 3D holding its home card as a borrower: 3D is drained as soon as its running job is
done (`home model sound needs GPU 3`), and sound comes back. With parking on, each of these switches costs
seconds, not minutes.

### 6. Draining a GPU and pinning a model

`POST /api/pool/gpus/2/drain`: replicas on GPU 2 get no new jobs and are unloaded when idle; nothing is placed
there. Models at home on GPU 2 load on their other eligible GPUs as borrowers. The drain survives restarts
(`pool.drained`). `POST /api/pool/gpus/2/resume` ends it.

`POST /api/pool/models/video/load` pins `video`: it is treated as if `min_replicas` were 1, so it is loaded now
and not unloaded when idle. A pin does not make it immune: as a borrower it still yields to the home models of
its cards. A pinned model **on its home GPU** is different: it never gives that card to a model that is not at
home there ([taking turns](#taking-turns-with-a-minimum-replica) is off for it). `.../unload` removes the pin.

## Not built yet: model processes that survive a server restart (OPT-F01)

Today every server stop ends every model process (34 restarts in 8 days each unloaded everything; the 27B alone
was loaded 55 times). Warm starts (`warm_start`, above) bring the generators back after a restart without making
them survive it. Letting the processes outlive the server was looked at in December 2026 and **not built**, because
it cannot be made safe without the changes below; this is the design for when it is wanted.

### Why it is not a small change

1. **systemd ends them anyway.** The unit has `KillMode=mixed`: after the server exits, whatever is left in the
   unit's control group is killed (SIGKILL after the stop timeout). Workers would have to run in a scope of their
   own (`systemd-run --user --scope --unit moonpie-worker-<id>-gpu<n>` around the spawn, or a
   `moonpie-workers.slice`), which is a change to how processes are started and an owner decision about the unit.
2. **Their output is a pipe to the server.** The supervisor starts every child with `stdio: pipe` and writes the
   rotated `logs/worker-*.log` itself. With the server gone the next write of a worker gets `EPIPE`/`SIGPIPE`
   and the worker dies. A surviving worker must write its log file itself (the server opens the file and passes the
   descriptor as stdout/stderr; rotation becomes copy-and-truncate or size checks in the worker runtime), and
   llama-server likewise (`--log-file`).
3. **They are told to die with the server.** Workers get `--parent-pid` and stop when the server's pid goes away;
   that flag must be left out for adoptable processes, and only for them.
4. **The start-up cleanup kills them.** `cleanupOrphans` ends every process recorded in `state/pool-children.json`
   whose pid and start time still match. Adoption replaces that step for processes that pass every check below;
   everything else is still ended exactly as today.
5. **The token is only in memory.** Each worker process gets a random `MOONPIE_WORKER_TOKEN`; after a restart the
   server could neither prove the process is its worker nor talk to it. The token would have to be kept in the
   state file (mode 0600, data directory, never logged), and llama-server has no token at all.
6. **Jobs in flight.** `JobService.recover()` queues a job that was running again; the adopted worker may still be
   running it. Only an idle process can be adopted (`/health.running` empty, state `ready`), or each running job is
   cancelled on the worker before the job is queued again.
7. **No process handle.** `SupervisedChild` wraps a `ChildProcess`; an adopted process has none. It needs an
   adopted-child variant: exit detected by polling `/proc/<pid>/stat` (start time), stop by signalling the process
   group, health checks as today.

### Design (behind a setting, default off)

- Setting `pool.keep_workers_on_restart` (default false), per model opt-in `pool.models.<id>.survive_restart` and
  `models.llm[].survive_restart`. Off: exactly today's behaviour, including the cleanup.
- On a clean stop with the setting on, idle replicas of opted-in models are left running (busy ones are drained
  and stopped as today). For each, `state/pool-replicas.json` (0600) records: replica id, model, GPUs, port, pid,
  process group, `/proc` start time, worker token (workers only), and a **command hash**: SHA-256 of the command,
  arguments without `--port`/`--parent-pid`, the environment the server set (names and values, token excluded), the
  worker manifest's `version` and the SHA-256 of the entry file (or of the llama-server binary and the GGUF paths).
- At start, before `cleanupOrphans`, each record is adopted only if **all** hold, else it is stopped (by process
  group, only when pid and start time still match, so a recycled pid is never signalled):
  1. the setting and the model's opt-in are still on, and the model still exists with the same GPUs;
  2. `/proc/<pid>/stat` start time equals the recorded one; the process belongs to this user;
  3. the command hash recomputed from today's registry equals the recorded one (a deploy that changes worker code,
     flags or the model file changes it, and the model reloads as today);
  4. the recorded port is listening and its socket belongs to that pid (`/proc/net/tcp` inode found under
     `/proc/<pid>/fd`);
  5. workers: `GET /health?nonce=<random>` answers with the HMAC proof of the recorded token (as `proveWorker` does
     at every start), `worker` equals the model id, `pid` equals the recorded pid, `state` is `ready`, `running` is
     empty; llama-server: `GET /health` answers 200 and `/props` names the recorded model file;
  6. VRAM: `nvidia-smi` lists the pid (or a pid of its process group) on exactly the recorded GPUs, and nothing
     else of ours is reserved there.
- An adopted replica enters the pool as `ready` with `loadedAt` = now (so `min_residency_s` applies) and the switch
  log gets `adopt: <model> on GPU n (survived restart)`. A failed check logs the reason
  (`not adopted: <model>: <check>`), and the model loads on demand as today.
- Deploy script (owner, outside this repository): a `--restart-workers` switch that sets the setting off for that
  one start (or deletes `state/pool-replicas.json`), used when worker environments or drivers changed in ways the
  hash cannot see (a CUDA or driver update, a venv rebuilt in place).
- Tests (fake workers, no GPU): survive and adopt; each check failing on its own (start time changed, hash changed,
  wrong token proof, port owned by another process, busy worker, missing from `nvidia-smi`) leads to a stop and an
  on-demand load; a recycled pid is never signalled; with the setting off the state file is ignored and the
  cleanup runs as today.

Gain: a restart costs no model loads and keeps LLM prompt caches. Risk: orphaned GPU processes if a check is
wrong, and stale workers after changes the hash cannot see; that is why it stays off until built and soaked.

## On one or two GPUs

The same rules apply; there is just less room, so more switching.

**One GPU.** Everything shares GPU 0. The shipped generator manifests name GPUs 1, 2 and 3 as homes. Those do
not exist here, so the generators have no home and are borrowers on GPU 0, the card the LLM keeps its minimum
replica on. No workaround is needed: the two sides [take turns](#taking-turns-with-a-minimum-replica).

- An image job arrives while the LLM is loaded and has been idle for `min_yield_idle_s` (20 s): the LLM is
  evicted, `image` loads and runs. Until then the job shows `qwen... keeps its minimum replica here until it has
  been idle for N s more`.
- When `image` has been idle with nothing queued for `min_return_idle_s` (300 s), the LLM loads again by itself
  (`min_replicas: 1`); a second picture in that time needs no load. With an LLM request waiting, it takes the card back after the running image job, once the
  image model's first `min_residency_s` is over.
- When both sides have queues, `max_service_s` decides how long one keeps the card before the other gets a turn,
  and `min_residency_s` keeps the pool from flapping. Raise `max_service_s` (for example to 600) if loads are
  slow and you prefer longer turns. Lower `min_yield_idle_s` if generator jobs should not wait 20 s for an idle
  LLM; raise it if agents lose the model between two calls.

Things to set on such a machine:

- `video`, `avatar` and `voice` list only GPUs 1 and 2 in their manifests. Without `eligible: [0]` in
  `pool.models.<id>` they are reported in `problems` (`none of its eligible GPUs exists on this machine`) and
  cannot run. The other shipped workers list GPU 0 already.
- **Parking** (`park: true`) where the host has the RAM, so a swap takes seconds. Otherwise every switch between
  kinds costs a model load.
- Optional: `home: [0]` on a generator makes it an equal of the LLM on that card. It then takes the card from an
  idle LLM at once (no `min_yield_idle_s`), and from a busy LLM with nothing queued as soon as the running
  requests finish. Use it when generator work matters more than keeping the LLM loaded.
- Optional: `min_replicas: 0` on the LLM loads it on demand only; it then has no minimum replica to protect.

The LLM cannot scale out (`max_replicas` is capped by the number of eligible GPUs). Video cannot use a pair: with
no usable pair it is placed on one GPU at once.

**Two GPUs.** A sensible layout: the LLM at home on GPU 0, the generators at home on GPU 1 and eligible on
`[1, 0]`. Generators swap among themselves on GPU 1 (parking helps). The LLM may scale out to GPU 1 when it is
idle (`pool.llm.<id>.eligible: [0, 1]`) and gives it back when a generator has a job. A generator that cannot
get GPU 1 takes GPU 0 from the LLM only as a last resort, by the turn-taking rules. A video pair `[1, 0]` needs
the LLM's card as well, which is the most expensive option; once the job has waited `solo_after_s`, a single
card that is cheaper to get wins, so video in practice runs solo on GPU 1. Set `solo_after_s: 0` to skip the
wait, or leave `pairs` empty.

On any machine: the host-RAM gate is independent of GPU count. A video worker that needs 62 GB of RAM will wait
on a 64 GB host while anything else is parked or loaded.

## Tunables

All under `pool` in `config.json`, in snake_case, with `load_retry` as a nested object. `GET /api/pool` returns
the live values as `tunables` in the same names and nesting, and `PATCH /api/pool` (scope `admin`) takes them
back: `tick_ms`, `min_residency_s`, `max_service_s`, `host_ram_reserve_mb`, `scale_in_idle_s`,
`scale_out_wait_s`, `min_yield_idle_s`, `min_return_idle_s`, `warm_start_delay_s`, `idle_ttl_follows_use`,
`idle_follow_ram_floor_mb`, `wait_free_s`, `vram_slack_mb`,
`park_ttl_s`, `load_retry` and `externals`. Unknown keys are refused. The answer is `{ok, tunables}`. The patch is written to `config.json` and
applies at once. The other keys in the table (`probe_ttl_ms`, `worker_port_base`, `simulate`, `enabled`,
`nvidia_smi`, `workers_dir`) are changed in the file.

```sh
curl -s -X PATCH $MOONPIE_URL/api/pool -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"max_service_s": 600, "min_yield_idle_s": 10}'
```

Send the whole object, not one key: read `tunables` from `GET /api/pool`, change what you want, add your
`externals`, and send that. As the route is written now, the body is filled in with the schema defaults before it
is merged into the config, so a key you leave out is written with its **default**, and `externals` left out
becomes an empty list. (Checked by parsing a one-key body with the route's schema; reported as a defect.) The
same holds for `PATCH /api/pool/models/{id}` and the fields `enabled` (default true) and `spawn.args`.

| Setting | Default | What it does | When to change it |
|---|---|---|---|
| `tick_ms` | 1000 | How often the scheduler re-evaluates when nothing wakes it | Rarely. Lower only in tests |
| `probe_ttl_ms` | 2000 | How long a GPU reading is reused | Rarely |
| `min_residency_s` | 60 | A fresh replica is not evicted for this long, unless a higher class waits or it has nothing left to do | Raise when model loads are slow and you see models swapping back and forth; lower on a single-GPU box where waiting a minute for a swap hurts |
| `max_service_s` | 300 | Rotation: longest a model keeps a GPU another model is blocked on | Lower for snappier sharing between kinds; raise when a load takes minutes and long turns are cheaper |
| `host_ram_reserve_mb` | 4096 | RAM that must stay available after a model starts | Raise on a host that swaps or runs other services; lower only with care |
| `scale_out_wait_s` | 3 | A queue must stay deeper than the free slots this long before an LLM replica is added | Raise if short bursts cause needless replica loads |
| `scale_in_idle_s` | 120 | An extra LLM replica goes back after this long idle | Raise if agent traffic comes in waves a few minutes apart |
| `min_yield_idle_s` | 20 | A model's minimum replica on its home GPU gives the card to a waiting model with no other option once it has been idle this long | Lower when generator jobs wait too long behind an idle LLM on a small machine; raise when agents lose the model between two calls |
| `min_return_idle_s` | 300 | A visitor on a model's home GPU keeps the card this long after its last use when the home model only wants its minimum replica back; a request for the home model takes it back at once. Per model: `return_idle_s` | Lower when the home model should be back sooner after a visit; 0 for the old rule (back once the visitor is idle and past `min_residency_s`) |
| `warm_start_delay_s` | 60 | Warm starts begin this long after the scheduler's first decision | Raise if the first minutes after a restart are busy |
| `idle_ttl_follows_use` | false | Idle replicas past `idle_ttl_s` / `scale_in_idle_s` stay until another model asks for their GPU or host RAM is tight | Turn on when the switch log shows reloads after idle unloads and nothing outside Moon-Pie needs the VRAM |
| `idle_follow_ram_floor_mb` | 16384 | With the above: idle replicas past their TTL leave while admissible host RAM is below `host_ram_reserve_mb` + this | Raise when loads wait for host RAM while idle models stay |
| `wait_free_s` | 180 | Longest wait for VRAM to be released after an unload | Raise if loads fail with "VRAM not free" on a slow driver |
| `vram_slack_mb` | 256 | Free VRAM may be this much under the need and still count | Rarely |
| `load_retry.max_failures` | 3 | Failed loads in a row before a model is unhealthy | |
| `load_retry.backoff_s` | 30 | First retry delay; doubles | |
| `load_retry.avoid_gpu_s` | 600 | The model avoids the GPU of a failed load this long | Set 0 on a one-GPU machine if a transient failure should not block the only card |
| `load_retry.unhealthy_retry_s` | 1800 | An unhealthy model is tried again after this long; 0 = only on request | |
| `park_ttl_s` | 1800 | A parked process is ended after this long | Lower when host RAM is tight (parked models hold RAM, which can block video); raise for faster swaps |
| `worker_port_base` | 9300 | First loopback port for workers. 100 ports are used (a two-GPU worker's ranks meet through a private file, not a second port) | When the range clashes with something else |
| `nvidia_smi` | `nvidia-smi` | The program the GPU readings come from | When it is not on the server's `PATH` |
| `workers_dir` | the `workers` directory of the checkout | Where `<id>/manifest.json` are found | A relocated workers tree |
| `simulate` | false | No `nvidia-smi`: `gpus` is the machine | Development and tests only |
| `enabled` | true | Off: only LLM replicas are placed, no worker is started | An LLM-only server |
| `mps_pipe_dirs` | `{}` | GPU index -> pipe directory of a CUDA MPS daemon the owner runs; used by models with `mps` | Only with MPS daemons running ([CUDA MPS](#cuda-mps-optional-off)) |

Per model (`pool.models.<id>`, or `PATCH /api/pool/models/{id}`; for an LLM the fields live in `models.llm[]`
and `pool.llm.<id>`):

| Setting | Default | When to change it |
|---|---|---|
| `home` | The manifest's home GPU (none for models with an idle TTL) | Always review on a machine that is not the 4-GPU reference layout |
| `eligible` | Home, then the manifest's order | To keep a model off a card (too small, too slow, reserved) |
| `vram_mb`, `vram_mb_by_gpu` | The manifest's | When your measurements differ. Too low risks out-of-memory failures; too high wastes the card |
| `host_ram_mb` | The manifest's | As above, for RAM |
| `min_replicas` | 0 for generators, 1 for the default LLM | Set 1 to keep a model always loaded on its home |
| `max_replicas` | The manifest's; 1 for an LLM | Raise for LLM elasticity |
| `idle_ttl_s` | The manifest's (0 = keep until the GPU is needed) | Set a value to free VRAM for foreign use when idle |
| `mps` | false | Join the CUDA MPS daemon of its GPU when one runs there ([CUDA MPS](#cuda-mps-optional-off)) |
| `priority` | See [Words](#words) | To change who wins ties and who is evicted first |
| `capacity` | The manifest's | Only if the worker really handles more jobs at once |
| `pairs`, `solo_after_s` | none; the manifest's | Two-GPU models: which cards, and how long to hold out for the pair |
| `park` | false | Turn on for models you swap often, if host RAM allows |
| `ops.<op>.gpu` | The manifest's `ops.<op>.gpu` | [Per-job GPU constraints](#per-job-gpu-constraints) for one op: `exclude_gpus`, `vram_mb`, `min_free_vram_mb`, `rules` |
| `load_timeout_s` | The manifest's `startup_timeout_s` | Slow disks |

Keys written by the admin routes: `drained` (GPUs), `pinned` (models).

## Looking at it

```sh
curl -s $MOONPIE_URL/api/pool -H "Authorization: Bearer $ADMIN_KEY"                  # the whole picture
curl -s "$MOONPIE_URL/api/pool/switches?limit=20" -H "Authorization: Bearer $ADMIN_KEY"
curl -sN $MOONPIE_URL/api/pool/events -H "Authorization: Bearer $ADMIN_KEY"          # live: snapshot, switch, replica, decisions
```

In the snapshot: `gpus[]` (`residents`, `reservations`, `vram_free_mb`, `vram_foreign_mb`, `draining`, `avoid`),
`replicas[]` (state, jobs, `drain_for`), `queues[]` (per class, oldest wait, `waiting_reason`), `models[]` (with
health), `decisions[]` (why each waiting model waits), `decision_log[]`, `problems[]` (for example a manifest
that could not be read), `host` (`ram_available_mb`, `ram_reserve_mb`), `tunables` (the names `PATCH /api/pool`
takes).

Status: the scenarios above are traced by reading `decide.ts`; they were not replayed on real GPUs for this page.
The server's own tests replay such situations on a simulated machine (`apps/server/test/pool/`); they were not
run for this revision. The admin routes (`drain`, `resume`, `PATCH /api/pool`, the snapshot) were run against a
simulated pool for an earlier revision. For this revision the turn-taking and per-job constraint sections, the
waiting reasons and the tunables were checked against `decide.ts`, `scheduler.ts`, `config.ts` and `index.ts`
by reading, and the `PATCH /api/pool` body handling by parsing sample bodies with the route's schema.
