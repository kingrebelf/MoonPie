# Undo for agent file edits

When an agent changes files you can take a whole turn back with one click: **Revert this turn**. A turn is one
message you sent and everything the agent did to answer it.

This works the same in the desktop app (local and server sessions) and in the web app's agent sessions.

## What you see

- Under the final answer of every turn that changed files there is a **Revert this turn** button (desktop: next
  to the "Files" row). The same button sits at the bottom of each Write and Edit card.
- Clicking it opens a list of the turn's files and what will happen to each: **restore** (put back as it was
  before the turn) or **delete** (the agent created it). Nothing changes until you press **Revert**.
- After a revert the button turns into a **Reverted** badge, and a short message says what happened.
- The button is greyed out while the agent is working: wait for it, or stop it, first.

## The safety rule: never overwrite a later change

Before anything is written, every file is checked against what the agent left. If a file changed since (you edited
it, a shell command touched it, or a later turn changed it again), the revert **refuses and changes nothing**, and
the dialog lists those files with the reason:

| Reason | What it means | What to do |
|---|---|---|
| changed since the agent wrote it | Someone or something edited the file afterwards | Keep everything, or "Revert the rest anyway" to leave this file as it is |
| deleted since the agent wrote it | The file is gone | Same as above |
| a later turn changed it too | A newer turn edited the same file | Revert the newer turn first, then this one |
| it exists again since | The agent's file was removed and something made a new one | Same as "changed" |

**Revert the rest anyway** reverts every file that is safe and leaves the listed ones exactly as they are.

## What is covered, and what is not

Covered: files written or edited by the agent's `write`, `edit` and `multi_edit` tools, including by its
sub-agents (they count as part of the turn that started them).

Not covered:

- Changes made by **shell commands** (`bash`): a script that edits or deletes files is not tracked. Its files are
  still checked, though: a file a command changed after the agent wrote it is never overwritten.
- Pictures, sounds and other files the **media tools** make. They are kept.
- **Incognito** sessions: nothing of them is kept, so there are no copies to go back to.
- Workers of a **swarm** or **orchestrator** session (each works in its own copy of the project; see
  [SWARM.md](SWARM.md)). The coordinator's own edits are covered.
- Empty folders the agent created are left in place.

## Where the copies live, and limits

Before the agent first changes a file in a turn, a copy of the original is saved next to the session's transcript,
in `<session>.checkpoints/` (desktop: the app's sessions folder; server: `.moonpie/sessions/` inside the project).
Identical copies are stored once. Deleting the session deletes its copies.

| Limit | Default | When it is reached |
|---|---|---|
| Largest file copied | 8 MB | The file is still edited, but its card says no copy was kept; that file cannot be reverted |
| Space for copies per session | 256 MB | The oldest turns are dropped first; they show no button any more |
| Turns kept per session | 100 | The oldest turns are dropped first |

## The agent is told

After a revert, the agent's next message carries a short note listing the files that went back, so it does not
assume its earlier edits are still there.

## For developers

- Harness: `CheckpointStore` (`packages/harness/src/checkpoints/store.ts`). An `Agent` with a session file gets one
  automatically (`AgentConfig.checkpoints`, `false` to turn it off). `agent.revertCheckpoint({ turnId } | { all: true },
  { skipConflicts })` returns a `RevertReport`. The file tools put the turn id in their result as `meta.checkpoint`.
- Server API: `GET /api/sessions/{id}/checkpoints` and `POST /api/sessions/{id}/checkpoints/revert` with
  `{"turn_id": "cp_..."}` or `{"all": true}`, plus `"skip_conflicts": true` to revert the rest. Scope `agents`;
  only the session's owner or an admin may revert; paths are relative to the project. A refused revert answers
  `200` with `"refused": true` and the `conflicts`; an unknown turn is `404`, an already-reverted one `409`.
  Shapes: `packages/shared/src/checkpoints.ts`.

```bash
curl -s -H "Authorization: Bearer $KEY" https://moonpie.example/api/sessions/ses_abc123/checkpoints
curl -s -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"turn_id":"cp_m3x9k2a1b2c3d4e5f6"}' https://moonpie.example/api/sessions/ses_abc123/checkpoints/revert
```

- Desktop IPC: `sessions.checkpoints` and `sessions.revertCheckpoint` (`apps/desktop/src/main/checkpoints.ts`).
